/**
 * k8s-lab scenarios: each one breaks a workload the way production breaks, then fixes it.
 *
 * Every scenario runs twice with different app names (round 1 and round 2), so the
 * on-call assistant sees the SAME failure in two different services. Round 1 gets
 * fixed and resolved (that becomes memory); round 2 checks that it's recalled.
 *
 * Manifests are plain JS objects; kubectl accepts JSON as well as YAML.
 */

const deployment = (app, ns, container, podSpecExtra = {}) => ({
  apiVersion: "apps/v1",
  kind: "Deployment",
  metadata: { name: app, namespace: ns, labels: { app } },
  spec: {
    replicas: 1,
    selector: { matchLabels: { app } },
    template: {
      metadata: { labels: { app } },
      spec: { terminationGracePeriodSeconds: 1, ...podSpecExtra, containers: [{ name: "app", ...container }] },
    },
  },
});

const rollout = (k, ns, app) => k(["-n", ns, "rollout", "status", `deployment/${app}`, "--timeout=150s"]);

export const SCENARIOS = [
  {
    id: "crashloop-missing-env",
    apps: ["payments-api", "billing-api"],
    title: (app) => `${app} pods in CrashLoopBackOff after deploy`,
    symptom: (app) => `${app} was just deployed and its pods keep restarting. Here's what I see:`,
    manifests: (app, ns) => [
      deployment(app, ns, {
        image: "busybox:1.36",
        env: [{ name: "APP", value: app }],
        command: ["sh", "-c",
          'echo "starting $APP v2.4.1"; if [ -z "$DB_URL" ]; then echo "FATAL: DB_URL is not set; refusing to start"; exit 1; fi; echo "connected to $DB_URL"; sleep 3600'],
      }),
    ],
    expect: ["CrashLoopBackOff"],
    minWait: 15,
    fix: (k, ns, app) => {
      k(["-n", ns, "set", "env", `deployment/${app}`, "DB_URL=postgres://db.internal:5432/app"]);
      rollout(k, ns, app);
    },
    fixNote: (app) => `Release dropped the DB_URL env var from ${app}; added it back to the Deployment and rolled out.`,
  },
  {
    id: "imagepull-bad-tag",
    apps: ["orders-api", "catalog-api"],
    title: (app) => `${app} deploy stuck: ImagePullBackOff`,
    symptom: (app) => `New ${app} release never came up. Rollout is stuck:`,
    manifests: (app, ns) => [deployment(app, ns, { image: "nginx:1.99.99-doesnotexist" })],
    expect: ["ImagePullBackOff", "ErrImagePull"],
    minWait: 20,
    fix: (k, ns, app) => {
      k(["-n", ns, "set", "image", `deployment/${app}`, "app=nginx:alpine"]);
      rollout(k, ns, app);
    },
    fixNote: () => "Image tag was never pushed (typo in release tag); pointed the Deployment at the published tag and rolled out.",
  },
  {
    id: "oomkilled",
    apps: ["search-indexer", "report-renderer"],
    title: (app) => `${app} OOMKilled / restarting`,
    symptom: (app) => `${app} keeps getting killed shortly after starting:`,
    manifests: (app, ns) => [
      deployment(app, ns, {
        image: "polinux/stress",
        command: ["stress"],
        args: ["--vm", "1", "--vm-bytes", "250M", "--vm-hang", "1"],
        resources: { limits: { memory: "100Mi" } },
      }),
    ],
    expect: ["OOMKilled"],
    minWait: 15,
    fix: (k, ns, app) => {
      k(["-n", ns, "set", "resources", `deployment/${app}`, "-c", "app", "--limits=memory=512Mi"]);
      rollout(k, ns, app);
    },
    fixNote: () => "Memory limit (100Mi) was below the working set (~250Mi); raised the limit to 512Mi.",
  },
  {
    id: "pending-insufficient-cpu",
    apps: ["ml-batch", "video-transcoder"],
    title: (app) => `${app} pods stuck Pending`,
    symptom: (app) => `${app} pods never get scheduled:`,
    manifests: (app, ns) => [deployment(app, ns, { image: "nginx:alpine", resources: { requests: { cpu: "64" } } })],
    expect: ["Unschedulable"],
    minWait: 5,
    fix: (k, ns, app) => {
      k(["-n", ns, "set", "resources", `deployment/${app}`, "-c", "app", "--requests=cpu=100m"]);
      rollout(k, ns, app);
    },
    fixNote: () => "CPU request (64 cores) was a units typo for 64m-class sizing; set requests to 100m and the pod scheduled.",
  },
  {
    id: "readiness-probe-404",
    apps: ["checkout-web", "account-web"],
    title: (app) => `${app} has no ready endpoints`,
    symptom: (app) => `${app} pods are Running but the service has no endpoints and traffic fails:`,
    manifests: (app, ns) => [
      deployment(app, ns, {
        image: "nginx:alpine",
        readinessProbe: { httpGet: { path: "/healthz", port: 80 }, initialDelaySeconds: 2, periodSeconds: 3 },
      }),
      {
        apiVersion: "v1",
        kind: "Service",
        metadata: { name: app, namespace: ns },
        spec: { selector: { app }, ports: [{ port: 80 }] },
      },
    ],
    expect: ["NotReady"],
    minWait: 20,
    extraEvidence: (ns, app) => [["-n", ns, "get", "endpoints", app]],
    fix: (k, ns, app) => {
      k(["-n", ns, "patch", `deployment/${app}`, "--type=json", "-p",
        JSON.stringify([{ op: "replace", path: "/spec/template/spec/containers/0/readinessProbe/httpGet/path", value: "/" }])]);
      rollout(k, ns, app);
    },
    fixNote: () => "Readiness probe pointed at /healthz, which the image doesn't serve (404); changed the probe path to /.",
  },
  {
    id: "missing-configmap",
    apps: ["notifications", "email-dispatcher"],
    title: (app) => `${app} stuck in CreateContainerConfigError`,
    symptom: (app) => `${app} pods won't start after the namespace was recreated:`,
    manifests: (app, ns) => [
      deployment(app, ns, {
        image: "busybox:1.36",
        command: ["sh", "-c", "echo smtp=$SMTP_HOST; sleep 3600"],
        envFrom: [{ configMapRef: { name: `${app}-config` } }],
      }),
    ],
    expect: ["CreateContainerConfigError"],
    minWait: 10,
    fix: (k, ns, app) => {
      k(["-n", ns, "create", "configmap", `${app}-config`, "--from-literal=SMTP_HOST=smtp.internal", "--from-literal=SMTP_PORT=587"]);
      k(["-n", ns, "rollout", "restart", `deployment/${app}`]);
      rollout(k, ns, app);
    },
    fixNote: (app) => `The ${app}-config ConfigMap wasn't recreated with the namespace; re-applied it from the config repo and restarted the Deployment.`,
  },
  {
    id: "redis-outage",
    apps: ["cart-worker", "session-worker"],
    title: (app) => `${app} errors: Redis connection refused`,
    symptom: (app) => `${app} is logging Redis errors and requests are failing:`,
    manifests: (app, ns) => [
      deployment("redis", ns, { image: "redis:7", ports: [{ containerPort: 6379 }] }),
      {
        apiVersion: "v1",
        kind: "Service",
        metadata: { name: "redis", namespace: ns },
        spec: { selector: { app: "redis" }, ports: [{ port: 6379 }] },
      },
      deployment(app, ns, {
        image: "redis:7",
        command: ["sh", "-c",
          `while true; do if out=$(redis-cli -h redis -p 6379 ping 2>&1) && [ "$out" = PONG ]; then echo "$(date -Iseconds) INFO ${app}: cache ok: $out"; else echo "$(date -Iseconds) ERROR ${app}: redis unavailable: $out"; fi; sleep 2; done`],
      }),
    ],
    // Healthy first, then the outage: scale Redis to zero.
    setup: (k, ns, app) => {
      rollout(k, ns, "redis");
      rollout(k, ns, app);
      k(["-n", ns, "scale", "deployment/redis", "--replicas=0"]);
    },
    expectLogs: /ERROR .*redis unavailable/,
    minWait: 10,
    evidence: (ns, app) => [
      ["-n", ns, "get", "pods"],
      ["-n", ns, "get", "deploy", "redis"],
      ["-n", ns, "get", "endpoints", "redis"],
      ["-n", ns, "logs", `deploy/${app}`, "--tail=8"],
    ],
    fix: (k, ns, app) => {
      k(["-n", ns, "scale", "deployment/redis", "--replicas=1"]);
      rollout(k, ns, "redis");
    },
    verifyLogs: /cache ok: PONG\s*$/,
    fixNote: () => "Redis Deployment had been scaled to 0 by a bad HPA/maintenance change; scaled it back to 1 and pinned minReplicas.",
  },
  {
    id: "job-backoff-403",
    apps: ["nightly-report", "weekly-export"],
    kind: "job",
    title: (app) => `${app} job failing (BackoffLimitExceeded)`,
    symptom: (app) => `The ${app} batch job failed overnight:`,
    manifests: (app, ns, fixed = false) => [
      {
        apiVersion: "batch/v1",
        kind: "Job",
        metadata: { name: app, namespace: ns, labels: { app } },
        spec: {
          backoffLimit: 1,
          template: {
            metadata: { labels: { app } },
            spec: {
              restartPolicy: "Never",
              containers: [{
                name: "app",
                image: "busybox:1.36",
                command: ["sh", "-c", fixed
                  ? `echo "INFO starting ${app}"; echo "INFO uploaded s3://reports-bucket/daily.csv"; exit 0`
                  : `echo "INFO starting ${app}"; echo "ERROR upload failed: AccessDenied: s3://reports-bucket/daily.csv (403 Forbidden)"; exit 2`],
              }],
            },
          },
        },
      },
    ],
    expect: ["BackoffLimitExceeded"],
    minWait: 10,
    evidence: (ns, app) => [
      ["-n", ns, "get", "jobs"],
      ["-n", ns, "describe", "job", app],
      ["-n", ns, "logs", `job/${app}`, "--tail=20"],
    ],
    fix: (k, ns, app, apply) => {
      k(["-n", ns, "delete", "job", app, "--wait=true"]);
      apply(SCENARIOS.find((s) => s.id === "job-backoff-403").manifests(app, ns, true));
      k(["-n", ns, "wait", "--for=condition=complete", `job/${app}`, "--timeout=120s"]);
    },
    fixNote: () => "Job's storage credentials had expired (403 AccessDenied); rotated the access key secret and re-ran the job.",
  },
  {
    id: "sidecar-down-jumphost",
    apps: ["acme-portal", "globex-portal"],
    title: (app) => `${app} (client) degraded: log-shipper sidecar down, pod 1/2 ready`,
    symptom: (app) =>
      `Client reports missing audit logs for ${app}. The portal container is serving traffic but the pod is 1/2 ready. ` +
      "I can't exec into the shipper sidecar because it keeps crashing, so I started a jumphost pod in the namespace to test from inside the cluster:",
    manifests: (app, ns) => [
      // The collector the sidecar should ship to (exists and works).
      deployment("audit-collector", ns, { image: "nginx:alpine" }),
      {
        apiVersion: "v1",
        kind: "Service",
        metadata: { name: "audit-collector", namespace: ns },
        spec: { selector: { app: "audit-collector" }, ports: [{ port: 80 }] },
      },
      {
        ...deployment(app, ns, { image: "nginx:alpine" }),
        spec: {
          replicas: 1,
          selector: { matchLabels: { app } },
          template: {
            metadata: { labels: { app, client: app.split("-")[0] } },
            spec: {
              terminationGracePeriodSeconds: 1,
              containers: [
                { name: "portal", image: "nginx:alpine" },
                {
                  name: "shipper",
                  image: "busybox:1.36",
                  // Typo in the collector hostname: the bug the jumphost reveals.
                  env: [{ name: "COLLECTOR_HOST", value: "audit-collectr" }],
                  command: ["sh", "-c",
                    'fails=0; while true; do if wget -q -T 3 -O /dev/null "http://$COLLECTOR_HOST/" 2>/tmp/e; then echo "$(date -Iseconds) INFO shipper: shipped batch to $COLLECTOR_HOST"; fails=0; else fails=$((fails+1)); echo "$(date -Iseconds) ERROR shipper: cannot reach collector $COLLECTOR_HOST: $(cat /tmp/e)"; if [ $fails -ge 3 ]; then echo "FATAL shipper: giving up after $fails attempts"; exit 1; fi; fi; sleep 2; done'],
                },
              ],
            },
          },
        },
      },
    ],
    expect: ["CrashLoopBackOff"],
    minWait: 20,
    // Start the jumphost (a throwaway debug pod with network tools) before collecting evidence.
    beforeEvidence: (k, ns) => {
      k(["-n", ns, "run", "jumphost", "--image=busybox:1.36", "--restart=Never", "--command", "--", "sleep", "3600"]);
      k(["-n", ns, "wait", "--for=condition=Ready", "pod/jumphost", "--timeout=90s"]);
    },
    evidence: (ns, app, k) => {
      const pod = k(["-n", ns, "get", "pods", "-l", `app=${app}`, "-o", "jsonpath={.items[0].metadata.name}"]).trim();
      return [
        ["-n", ns, "get", "pods", "-l", `app=${app}`],
        ["-n", ns, "describe", "pod", pod],
        ["-n", ns, "logs", pod, "-c", "shipper", "--previous", "--tail=10"],
        ["-n", ns, "exec", "jumphost", "--", "nslookup", "audit-collectr"],
        ["-n", ns, "exec", "jumphost", "--", "nslookup", "audit-collector"],
        ["-n", ns, "exec", "jumphost", "--", "wget", "-q", "-S", "-T", "3", "-O", "/dev/null", "http://audit-collector/"],
      ];
    },
    fix: (k, ns, app) => {
      k(["-n", ns, "set", "env", `deployment/${app}`, "-c", "shipper", "COLLECTOR_HOST=audit-collector"]);
      rollout(k, ns, app);
      k(["-n", ns, "delete", "pod", "jumphost", "--wait=false"], { allowFail: true });
    },
    fixNote: () =>
      "Shipper sidecar had a typo in COLLECTOR_HOST (audit-collectr). Confirmed via nslookup from a jumphost pod; corrected the env var and rolled out.",
  },
  {
    id: "stale-version-quota",
    apps: ["pricing-api", "inventory-api"],
    title: (app) => `${app} still serving old version after v2 rollout`,
    symptom: (app) =>
      `We rolled out ${app} v2 twenty minutes ago but clients are still seeing v1 behaviour. Rollout looks stuck:`,
    manifests: (app, ns, version = "v1") => [
      {
        apiVersion: "v1",
        kind: "ResourceQuota",
        metadata: { name: "compute-quota", namespace: ns },
        spec: { hard: { "limits.memory": "600Mi", pods: "10" } },
      },
      {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name: app, namespace: ns, labels: { app } },
        spec: {
          replicas: 3,
          progressDeadlineSeconds: 30,
          strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
          selector: { matchLabels: { app } },
          template: {
            metadata: { labels: { app, version } },
            spec: {
              terminationGracePeriodSeconds: 1,
              containers: [{
                name: "app",
                image: version === "v1" ? "nginx:1.26-alpine" : "nginx:1.27-alpine",
                env: [{ name: "APP_VERSION", value: version }],
                // v2 doubled the memory limit; with 3 pods + 1 surge pod that exceeds the quota.
                resources: {
                  requests: { memory: "64Mi", cpu: "10m" },
                  limits: { memory: version === "v1" ? "128Mi" : "256Mi" },
                },
              }],
            },
          },
        },
      },
    ],
    setup: (k, ns, app, apply) => {
      rollout(k, ns, app); // v1 healthy
      apply(SCENARIOS.find((s) => s.id === "stale-version-quota").manifests(app, ns, "v2").slice(1)); // ship v2
    },
    detectDeployment: true,
    expect: ["ProgressDeadlineExceeded"],
    minWait: 32,
    evidence: (ns, app) => [
      ["-n", ns, "rollout", "status", `deployment/${app}`, "--timeout=5s"],
      ["-n", ns, "get", "rs", "-o", "wide"],
      ["-n", ns, "get", "pods", "-o", "custom-columns=NAME:.metadata.name,VERSION:.metadata.labels.version,IMAGE:.spec.containers[0].image,STATUS:.status.phase"],
      ["-n", ns, "describe", "deployment", app],
      ["-n", ns, "get", "events", "--field-selector", "reason=FailedCreate"],
      ["-n", ns, "describe", "resourcequota", "compute-quota"],
    ],
    fix: (k, ns, app) => {
      k(["-n", ns, "patch", "resourcequota", "compute-quota", "--type=merge", "-p", JSON.stringify({ spec: { hard: { "limits.memory": "2Gi" } } })]);
      k(["-n", ns, "rollout", "restart", `deployment/${app}`]); // retry now instead of waiting for controller backoff
      rollout(k, ns, app);
    },
    verify: (k, ns, app) => {
      const versions = k(["-n", ns, "get", "pods", "-l", `app=${app}`, "--field-selector=status.phase=Running", "-o", "jsonpath={.items[*].metadata.labels.version}"]).trim().split(/\s+/);
      if (!versions.length || versions.some((v) => v !== "v2")) throw new Error(`pods not all on v2: ${versions.join(",")}`);
      return `all ${versions.length} pods on v2`;
    },
    fixNote: () =>
      "v2 raised the memory limit to 256Mi; 3 pods + 1 surge pod exceeded the namespace's 600Mi ResourceQuota, so no v2 pod could be created and all pods stayed on v1. Raised the quota to 2Gi and the rollout completed.",
  },
  {
    id: "node-heap-oom",
    apps: ["recommendations-api", "analytics-api"],
    title: (app) => `${app} crashing: JavaScript heap out of memory`,
    symptom: (app) => `${app} keeps restarting. It's not OOMKilled (container limit is 768Mi) but it dies on startup:`,
    manifests: (app, ns) => [
      deployment(app, ns, {
        image: "node:22-alpine",
        env: [{ name: "NODE_OPTIONS", value: "--max-old-space-size=64" }],
        command: ["node", "-e",
          `const shards=[];for(let i=0;i<40;i++){shards.push(new Array(1e6).fill(i));if(i%10===0)console.log('${app}: warmed cache shard '+i)}console.log('${app}: model loaded, serving');setInterval(()=>{},1<<30)`],
        resources: { limits: { memory: "768Mi" } },
      }),
    ],
    expect: ["CrashLoopBackOff"],
    minWait: 20,
    fix: (k, ns, app) => {
      k(["-n", ns, "set", "env", `deployment/${app}`, "NODE_OPTIONS=--max-old-space-size=512"]);
      rollout(k, ns, app);
    },
    fixNote: () =>
      "Node heap was capped at 64MB by NODE_OPTIONS (--max-old-space-size=64) while the cache needs ~300MB; raised it to 512 (container limit 768Mi). Not a container OOM kill.",
  },
];

/**
 * Synthetic-but-faithful kubectl output for each k8s-lab scenario, parameterized by
 * app name and namespace, so tests can check that the SAME failure in two different
 * apps matches while DIFFERENT failures don't. Shapes follow real `kubectl describe`,
 * `get events` and `logs` output from a kind cluster.
 */
type Fixture = (app: string, ns: string) => string;

const hash = (app: string) => (app.length * 7919).toString(36).padEnd(5, "x").slice(0, 5);
const pod = (app: string) => `${app}-6d9f8b7c4-${hash(app)}`;

function describe(app: string, ns: string, image: string, state: string, extra: string, events: string): string {
  return `$ kubectl -n ${ns} get pods
NAME                       READY   STATUS    RESTARTS      AGE
${pod(app)}   0/1     ${state.split("\n")[0]!.trim()}   4 (21s ago)   2m

$ kubectl -n ${ns} describe pod ${pod(app)}
Name:             ${pod(app)}
Namespace:        ${ns}
Node:             lab-control-plane/172.18.0.2
Labels:           app=${app}
Status:           Running
Containers:
  app:
    Image:          ${image}
    State:          ${state}
${extra}
Conditions:
  Type              Status
  Ready             False
  ContainersReady   False
Events:
  Type     Reason     Age                From               Message
  ----     ------     ----               ----               -------
  Normal   Scheduled  2m                 default-scheduler  Successfully assigned ${ns}/${pod(app)} to lab-control-plane
${events}`;
}

export const K8S_SCENARIOS: Record<string, Fixture> = {
  "crashloop-missing-env": (app, ns) =>
    describe(
      app,
      ns,
      "busybox:1.36",
      "Waiting\n      Reason:       CrashLoopBackOff",
      "    Last State:     Terminated\n      Reason:       Error\n      Exit Code:    1",
      `  Warning  BackOff    12s (x9 over 1m)   kubelet            Back-off restarting failed container app in pod ${pod(app)}_${ns}

$ kubectl -n ${ns} logs ${pod(app)} --previous
starting ${app} v2.4.1
FATAL: DB_URL is not set; refusing to start`,
    ),

  "imagepull-bad-tag": (app, ns) =>
    describe(
      app,
      ns,
      "nginx:1.99.99-doesnotexist",
      "Waiting\n      Reason:       ImagePullBackOff",
      "",
      `  Normal   Pulling    40s (x3 over 1m)   kubelet            Pulling image "nginx:1.99.99-doesnotexist"
  Warning  Failed     39s (x3 over 1m)   kubelet            Failed to pull image "nginx:1.99.99-doesnotexist": rpc error: code = NotFound desc = failed to pull and unpack image "docker.io/library/nginx:1.99.99-doesnotexist": docker.io/library/nginx:1.99.99-doesnotexist: not found
  Warning  Failed     39s (x3 over 1m)   kubelet            Error: ErrImagePull
  Normal   BackOff    12s (x4 over 1m)   kubelet            Back-off pulling image "nginx:1.99.99-doesnotexist"
  Warning  Failed     12s (x4 over 1m)   kubelet            Error: ImagePullBackOff`,
    ),

  oomkilled: (app, ns) =>
    describe(
      app,
      ns,
      "polinux/stress",
      "Waiting\n      Reason:       CrashLoopBackOff",
      "    Last State:     Terminated\n      Reason:       OOMKilled\n      Exit Code:    137\n    Limits:\n      memory:  100Mi",
      `  Warning  BackOff    8s (x6 over 1m)    kubelet            Back-off restarting failed container app in pod ${pod(app)}_${ns}

$ kubectl -n ${ns} logs ${pod(app)} --previous
stress: info: [1] dispatching hogs: 0 cpu, 0 io, 1 vm, 0 hdd`,
    ),

  "pending-insufficient-cpu": (app, ns) =>
    `$ kubectl -n ${ns} get pods
NAME                       READY   STATUS    RESTARTS   AGE
${pod(app)}   0/1     Pending   0          1m

$ kubectl -n ${ns} describe pod ${pod(app)}
Name:             ${pod(app)}
Namespace:        ${ns}
Node:             <none>
Status:           Pending
Containers:
  app:
    Image:      nginx:alpine
    Requests:
      cpu:        64
Conditions:
  Type           Status
  PodScheduled   False
Events:
  Type     Reason            Age   From               Message
  ----     ------            ----  ----               -------
  Warning  FailedScheduling  58s   default-scheduler  0/1 nodes are available: 1 Insufficient cpu. preemption: 0/1 nodes are available: 1 No preemption victims found for incoming pod.`,

  "readiness-probe-404": (app, ns) =>
    describe(
      app,
      ns,
      "nginx:alpine",
      "Running",
      "    Ready:          False\n    Readiness:      http-get http://:80/healthz delay=2s timeout=1s period=3s",
      `  Warning  Unhealthy  3s (x20 over 1m)   kubelet            Readiness probe failed: HTTP probe failed with statuscode: 404

$ kubectl -n ${ns} get endpoints ${app}
NAME     ENDPOINTS   AGE
${app}   <none>      1m`,
    ),

  "missing-configmap": (app, ns) =>
    describe(
      app,
      ns,
      "busybox:1.36",
      "Waiting\n      Reason:       CreateContainerConfigError",
      "",
      `  Warning  Failed     5s (x8 over 1m)    kubelet            Error: configmap "${app}-config" not found`,
    ),

  "redis-outage": (app, ns) =>
    `$ kubectl -n ${ns} get pods
NAME                       READY   STATUS    RESTARTS   AGE
${pod(app)}   1/1     Running   0          2m

$ kubectl -n ${ns} get deploy redis
NAME    READY   UP-TO-DATE   AVAILABLE   AGE
redis   0/0     0            0           2m

$ kubectl -n ${ns} logs deploy/${app} --tail=6
2026-12-21T02:31:04+00:00 INFO ${app}: cache ok: PONG
2026-12-21T02:31:06+00:00 ERROR ${app}: redis unavailable: Could not connect to Redis at redis:6379: Connection refused
2026-12-21T02:31:08+00:00 ERROR ${app}: redis unavailable: Could not connect to Redis at redis:6379: Connection refused
2026-12-21T02:31:10+00:00 ERROR ${app}: redis unavailable: Could not connect to Redis at redis:6379: Connection refused`,

  "job-backoff-403": (app, ns) =>
    `$ kubectl -n ${ns} get jobs
NAME     STATUS   COMPLETIONS   DURATION   AGE
${app}   Failed   0/1           70s        70s

$ kubectl -n ${ns} describe job ${app}
Name:             ${app}
Namespace:        ${ns}
Pods Statuses:    0 Active (0 Ready) / 0 Succeeded / 3 Failed
Events:
  Type     Reason                Age   From            Message
  ----     ------                ----  ----            -------
  Normal   SuccessfulCreate      70s   job-controller  Created pod: ${app}-${hash(app)}
  Warning  BackoffLimitExceeded  5s    job-controller  Job has reached the specified backoff limit

$ kubectl -n ${ns} logs job/${app}
INFO starting ${app}
ERROR upload failed: AccessDenied: s3://reports-bucket/daily.csv (403 Forbidden)`,

  "sidecar-down-jumphost": (app, ns) =>
    `$ kubectl -n ${ns} get pods
NAME                       READY   STATUS             RESTARTS      AGE
${pod(app)}   1/2     CrashLoopBackOff   3 (15s ago)   1m

$ kubectl -n ${ns} describe pod ${pod(app)}
Containers:
  portal:
    Image:          nginx:alpine
    State:          Running
    Ready:          True
  shipper:
    Image:          busybox:1.36
    State:          Waiting
      Reason:       CrashLoopBackOff
    Last State:     Terminated
      Reason:       Error
      Exit Code:    1
    Environment:
      COLLECTOR_HOST:  audit-collectr
Events:
  Warning  BackOff  10s (x5 over 50s)  kubelet  Back-off restarting failed container shipper in pod ${pod(app)}_${ns}

$ kubectl -n ${ns} logs ${pod(app)} -c shipper --previous
2026-12-21T02:40:01+00:00 ERROR shipper: cannot reach collector audit-collectr: wget: bad address 'audit-collectr'
2026-12-21T02:40:03+00:00 ERROR shipper: cannot reach collector audit-collectr: wget: bad address 'audit-collectr'
FATAL shipper: giving up after 3 attempts

$ kubectl -n ${ns} exec jumphost -- nslookup audit-collectr
** server can't find audit-collectr.${ns}.svc.cluster.local: NXDOMAIN

$ kubectl -n ${ns} exec jumphost -- nslookup audit-collector
Name:	audit-collector.${ns}.svc.cluster.local
Address: 10.96.141.7`,

  "stale-version-quota": (app, ns) =>
    `$ kubectl -n ${ns} rollout status deployment/${app} --timeout=5s
Waiting for deployment "${app}" rollout to finish: 0 out of 3 new replicas have been updated...
error: deployment "${app}" exceeded its progress deadline

$ kubectl -n ${ns} get rs -o wide
NAME                  DESIRED   CURRENT   READY   AGE   CONTAINERS   IMAGES
${app}-5c8d9f7b6d     3         3         3       2m    app          nginx:1.26-alpine
${app}-7f4b8c9d5e     1         0         0       50s   app          nginx:1.27-alpine

$ kubectl -n ${ns} get pods -o custom-columns=NAME:.metadata.name,VERSION:.metadata.labels.version,IMAGE:.spec.containers[0].image
NAME                        VERSION   IMAGE
${app}-5c8d9f7b6d-a1b2c     v1        nginx:1.26-alpine
${app}-5c8d9f7b6d-d3e4f     v1        nginx:1.26-alpine
${app}-5c8d9f7b6d-g5h6i     v1        nginx:1.26-alpine

$ kubectl -n ${ns} describe deployment ${app}
Conditions:
  Type             Status  Reason
  ----             ------  ------
  Available        True    MinimumReplicasAvailable
  ReplicaFailure   True    FailedCreate
  Progressing      False   ProgressDeadlineExceeded

$ kubectl -n ${ns} get events --field-selector reason=FailedCreate
LAST SEEN   TYPE      REASON         OBJECT                       MESSAGE
12s         Warning   FailedCreate   replicaset/${app}-7f4b8c9d5e   Error creating: pods "${app}-7f4b8c9d5e-x9z8y" is forbidden: exceeded quota: compute-quota, requested: limits.memory=256Mi, used: limits.memory=384Mi, limited: limits.memory=600Mi`,

  "node-heap-oom": (app, ns) =>
    describe(
      app,
      ns,
      "node:22-alpine",
      "Waiting\n      Reason:       CrashLoopBackOff",
      "    Last State:     Terminated\n      Reason:       Error\n      Exit Code:    134\n    Limits:\n      memory:  768Mi\n    Environment:\n      NODE_OPTIONS:  --max-old-space-size=64",
      `  Warning  BackOff    9s (x5 over 1m)    kubelet            Back-off restarting failed container app in pod ${pod(app)}_${ns}

$ kubectl -n ${ns} logs ${pod(app)} --previous
${app}: warmed cache shard 0
<--- Last few GCs --->
[1:0x7f2a1c000000]     1532 ms: Mark-Compact 62.1 (66.3) -> 61.8 (66.8) MB, 120.4 / 0.0 ms  (average mu = 0.21) allocation failure; scavenge might not succeed
FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory`,
    ),
};

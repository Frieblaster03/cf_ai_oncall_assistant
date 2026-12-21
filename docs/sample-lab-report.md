# Sample k8s-lab report (real Llama 3.3, local kind cluster)

> Produced by `npm run lab -- --only crashloop-missing-env` against `wrangler dev` with the real Workers AI binding. Round 1: Llama diagnoses the crash from raw `kubectl` output; the runner fixes it and resolves the incident. Round 2: the same bug in another app, and the assistant leads with the earlier fix.

Run: 2026-12-21T02:35:47Z

Assistant: http://localhost:8787 · cluster context: `kind-lab`

| Scenario | Round 1 (break → fix → resolve) | Round 2 recall |
|---|---|---|
| crashloop-missing-env | payments-api: CrashLoopBackOff → rollout complete | PASS |

## crashloop-missing-env

### Round 1: payments-api (incident inc-ab4c3cb2)

**Observed:** CrashLoopBackOff

<details><summary>Evidence sent to the assistant</summary>

```text
$ kubectl -n lab-crashloop-missing-env get pods
NAME                           READY   STATUS             RESTARTS      AGE
payments-api-cf74cf5b8-p6zgz   0/1     CrashLoopBackOff   1 (12s ago)   15s

$ kubectl -n lab-crashloop-missing-env describe pod payments-api-cf74cf5b8-p6zgz
Name:             payments-api-cf74cf5b8-p6zgz
Namespace:        lab-crashloop-missing-env
Priority:         0
Service Account:  default
Node:             lab-control-plane/172.18.0.2
Start Time:       Sun, 20 Dec 2026 20:35:48 -0600
Labels:           app=payments-api
                  pod-template-hash=cf74cf5b8
Annotations:      <none>
Status:           Running
IP:               10.244.0.6
IPs:
  IP:           10.244.0.6
Controlled By:  ReplicaSet/payments-api-cf74cf5b8
Containers:
  app:
    Container ID:  containerd://5ca88b985bfebf0f71725e507007920f895df91e9e4d6f2e0d282dff27bdda5f
    Image:         busybox:1.36
    Image ID:      docker.io/library/busybox@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
    Port:          <none>
    Host Port:     <none>
    Command:
      sh
      -c
      echo "starting $APP v2.4.1"; if [ -z "$DB_URL" ]; then echo "FATAL: DB_URL is not set; refusing to start"; exit 1; fi; echo "connected to $DB_URL"; sleep 3600
    State:          Waiting
      Reason:       CrashLoopBackOff
    Last State:     Terminated
      Reason:       Error
      Exit Code:    1
      Started:      Sun, 20 Dec 2026 20:35:51 -0600
      Finished:     Sun, 20 Dec 2026 20:35:51 -0600
    Ready:          False
    Restart Count:  1
    Environment:
      APP:  payments-api
    Mounts:
      /var/run/secrets/kubernetes.io/serviceaccount from kube-api-access-hlvf2 (ro)
Conditions:
  Type                        Status
  PodReadyToStartContainers   True 
  Initialized                 True 
  Ready                       False 
  ContainersReady             False 
  PodScheduled                True 
Volumes:
  kube-api-access-hlvf2:
    Type:                    Projected (a volume that contains injected data from multiple sources)
    TokenExpirationSeconds:  3607
    ConfigMapName:           kube-root-ca.crt
    Optional:                false
    DownwardAPI:             true
QoS Class:                   BestEffort
Node-Selectors:              <none>
Tolerations:                 node.kubernetes.io/not-ready:NoExecute op=Exists for 300s
                             node.kubernetes.io/unreachable:NoExecute op=Exists for 300s
Events:
  Type     Reason     Age                From               Message
  ----     ------     ----               ----               -------
  Normal   Scheduled  15s                default-scheduler  Successfully assigned lab-crashloop-missing-env/payments-api-cf74cf5b8-p6zgz to lab-control-plane
  Normal   Pulling    15s                kubelet            spec.containers{app}: Pulling image "busybox:1.36"
  Normal   Pulled     12s                kubelet            spec.containers{app}: Successfully pulled image "busybox:1.36" in 2.383s (2.383s including waiting). Image size: 2217006 bytes.
  Normal   Created    12s (x2 over 12s)  kubelet            spec.containers{app}: Container created
  Normal   Started    12s (x2 over 12s)  kubelet            spec.containers{app}: Container started
  Normal   Pulled     12s                kubelet            spec.containers{app}: Container image "busybox:1.36" already present on machine and can be accessed by the pod
  Warning  BackOff    10s (x2 over 11s)  kubelet            spec.containers{app}: Back-off restarting failed container app in pod payments-api-cf74cf5b8-p6zgz_lab-crashloop-missing-env(8deb546c-e0d6-417e-b275-0dc731ad2bef)

$ kubectl -n lab-crashloop-missing-env logs payments-api-cf74cf5b8-p6zgz --previous --tail=30
starting payments-api v2.4.1
FATAL: DB_URL is not set; refusing to start
```
</details>

**Recalled:** nothing

**Assistant answer:**

1. **Likely cause**: The `DB_URL` environment variable is not set in the `payments-api` container, causing it to exit with a non-zero status code and resulting in a CrashLoopBackOff. Confidence: high.
2. **Why**: The log output from the container shows the message "FATAL: DB_URL is not set; refusing to start", indicating that the `DB_URL` variable is not defined. Additionally, the container's command checks for the presence of `DB_URL` and exits with a non-zero status code if it is not set.
3. **Next commands**:
    ```bash
kubectl -n lab-crashloop-missing-env get deployments payments-api -o yaml
```
    Look for the `env` section to see if `DB_URL` is defined.
    ```bash
kubectl -n lab-crashloop-missing-env describe deployment payments-api
```
    Check the output for any environment variable definitions.
    ```bash
kubectl -n lab-crashloop-missing-env get configmaps -o wide
```
    Verify if there are any ConfigMaps that might be used to define environment variables.
4. **Mitigation**: To restore service, define the `DB_URL` environment variable in the `payments-api` deployment. This can be done by updating the deployment YAML file or by creating a ConfigMap with the required environment variable. Avoid deleting the pod or deployment, as this may cause data loss or other unintended consequences. Instead, update the deployment configuration to include the missing environment variable.

**Fix applied:** Release dropped the DB_URL env var from payments-api; added it back to the Deployment and rolled out. (rollout complete)

### Round 2: billing-api (incident inc-3bf3debd)

**Observed:** CrashLoopBackOff

<details><summary>Evidence sent to the assistant</summary>

```text
$ kubectl -n lab-crashloop-missing-env-2 get pods
NAME                           READY   STATUS             RESTARTS      AGE
billing-api-795bc8ccfb-jr2wg   0/1     CrashLoopBackOff   4 (68s ago)   2m33s

$ kubectl -n lab-crashloop-missing-env-2 describe pod billing-api-795bc8ccfb-jr2wg
Name:             billing-api-795bc8ccfb-jr2wg
Namespace:        lab-crashloop-missing-env-2
Priority:         0
Service Account:  default
Node:             lab-control-plane/172.18.0.2
Start Time:       Sun, 20 Dec 2026 20:36:11 -0600
Labels:           app=billing-api
                  pod-template-hash=795bc8ccfb
Annotations:      <none>
Status:           Running
IP:               10.244.0.8
IPs:
  IP:           10.244.0.8
Controlled By:  ReplicaSet/billing-api-795bc8ccfb
Containers:
  app:
    Container ID:  containerd://3ce77391b3743a1d5b8a567b0f8c665880019f169c0f1cbbaf081857a72b7075
    Image:         busybox:1.36
    Image ID:      docker.io/library/busybox@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
    Port:          <none>
    Host Port:     <none>
    Command:
      sh
      -c
      echo "starting $APP v2.4.1"; if [ -z "$DB_URL" ]; then echo "FATAL: DB_URL is not set; refusing to start"; exit 1; fi; echo "connected to $DB_URL"; sleep 3600
    State:          Waiting
      Reason:       CrashLoopBackOff
    Last State:     Terminated
      Reason:       Error
      Exit Code:    1
      Started:      Sun, 20 Dec 2026 20:37:36 -0600
      Finished:     Sun, 20 Dec 2026 20:37:36 -0600
    Ready:          False
    Restart Count:  4
    Environment:
      APP:  billing-api
    Mounts:
      /var/run/secrets/kubernetes.io/serviceaccount from kube-api-access-k5pgt (ro)
Conditions:
  Type                        Status
  PodReadyToStartContainers   True 
  Initialized                 True 
  Ready                       False 
  ContainersReady             False 
  PodScheduled                True 
Volumes:
  kube-api-access-k5pgt:
    Type:                    Projected (a volume that contains injected data from multiple sources)
    TokenExpirationSeconds:  3607
    ConfigMapName:           kube-root-ca.crt
    Optional:                false
    DownwardAPI:             true
QoS Class:                   BestEffort
Node-Selectors:              <none>
Tolerations:                 node.kubernetes.io/not-ready:NoExecute op=Exists for 300s
                             node.kubernetes.io/unreachable:NoExecute op=Exists for 300s
Events:
  Type     Reason     Age                  From               Message
  ----     ------     ----                 ----               -------
  Normal   Scheduled  2m33s                default-scheduler  Successfully assigned lab-crashloop-missing-env-2/billing-api-795bc8ccfb-jr2wg to lab-control-plane
  Normal   Pulled     69s (x5 over 2m32s)  kubelet            spec.containers{app}: Container image "busybox:1.36" already present on machine and can be accessed by the pod
  Normal   Created    69s (x5 over 2m32s)  kubelet            spec.containers{app}: Container created
  Normal   Started    68s (x5 over 2m32s)  kubelet            spec.containers{app}: Container started
  Warning  BackOff    2s (x5 over 2m31s)   kubelet            spec.containers{app}: Back-off restarting failed container app in pod billing-api-795bc8ccfb-jr2wg_lab-crashloop-missing-env-2(ae680db7-69a4-49f1-bc1b-d4713c13f692)

$ kubectl -n lab-crashloop-missing-env-2 logs billing-api-795bc8ccfb-jr2wg --previous --tail=30
starting billing-api v2.4.1
FATAL: DB_URL is not set; refusing to start
```
</details>

**Recalled:** payments-api pods in CrashLoopBackOff after deploy (inc-ab4c3cb2, score 0.95)

**Assistant answer:**

This looks like "payments-api pods in CrashLoopBackOff after deploy" from Dec 21, which was fixed by adding back the DB_URL environment variable to the Deployment.
1. **Likely cause** - The DB_URL environment variable is missing from the billing-api deployment, causing the pods to crash. Confidence: high.
2. **Why** - The log line "FATAL: DB_URL is not set; refusing to start" indicates that the container is exiting due to the unset DB_URL variable.
3. **Next commands** - 
```bash
kubectl -n lab-crashloop-missing-env-2 get deployment billing-api -o yaml
```
Look for the DB_URL environment variable in the deployment configuration.
```bash
kubectl -n lab-crashloop-missing-env-2 describe deployment billing-api
```
Check the deployment description for any issues or missing environment variables.
```bash
kubectl -n lab-crashloop-missing-env-2 exec -it billing-api-795bc8ccfb-jr2wg -- env
```
List the environment variables in the container to verify if DB_URL is set.
4. **Mitigation** - The fastest safe way to restore service is to add the DB_URL environment variable back to the billing-api deployment. This can be done by updating the deployment configuration with the correct environment variable. Avoid making any destructive changes, such as deleting the deployment or pods, as this could lead to data loss or further disruptions. Instead, update the deployment configuration and allow Kubernetes to roll out the changes.

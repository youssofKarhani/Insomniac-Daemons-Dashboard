/**
 * Timings copied from the platform's configuration (read-only reference repo).
 * Source files are named so the values can be re-checked when the platform changes.
 */
export const CONFIG = {
  /** k8s/keda/scaledobject.yaml: pollingInterval */
  kedaPollSeconds: 15,
  /** k8s/keda/scaledobject.yaml: cooldownPeriod */
  kedaCooldownSeconds: 120,
  /** k8s/autoscaler/cluster-autoscaler.yaml: --scale-down-unneeded-time */
  caScaleDownSeconds: 120,
  /** services/control_plane/idle_watchdog.py: idle_threshold_seconds */
  watchdogIdleSeconds: 1800,
  /** terraform/modules/sqs/main.tf: maxReceiveCount */
  maxReceiveCount: 3,
  /** services/ai_worker/worker.py: relevance_threshold default */
  layaRelevanceThreshold: 0.35,
  /** services/ai_worker/worker.py: verification pass threshold */
  layaVerifyThreshold: 0.4,
  /**
   * docs/architecture/01-master-architecture.md: GPU start only, from GPU launch to model
   * ready. A full cold start (everything asleep) first waits for the control plane to boot
   * and its pods to start; see fullColdStartSampleSeconds().
   */
  coldStartSeconds: [90, 150] as const,
  /**
   * The start actually timed on 2026-12-13, EC2 launch to model ready, including a 10 GB vLLM
   * image pull (services/common/config.py: WORKER_GATEWAY_READY_TIMEOUT_SECONDS). The range above
   * is the documented design figure: it paces the samples and must not be quoted as measured.
   */
  coldStartObservedMinutes: 30,
  /** Live control-plane instance type, checked 2026-11-18 (the platform docs say t3.small). */
  controlPlaneType: "t3.medium",
  /**
   * EventBridge rule personal-ai-control-plane-prewarm. Since 2026-12-10 it is skipped while the
   * home PC is online (services/wake_lambda/handler.py: handle_scheduled_prewarm).
   * Switched off on 2026-12-13 (terraform/dev/variables.tf: enable_scheduled_prewarm = false).
   * The time still describes runs recorded before then. If the schedule is turned back on, restore
   * the "Next 06:55 UTC" wording in ui/status.ts and ui/describe.ts and the clock's copy.
   */
  prewarmUtc: "06:55",
  prewarmOffSince: "13 December 2026",

  // ---- Home PC as primary worker (platform main, PRs #1 and #2, merged 2026-12-10) ----

  /** docs/home-node-contract.md section 9: heartbeat PutItem every 30 s (Home-node README agrees). */
  heartbeatSeconds: 30,
  /** services/wake_lambda/jobs_api.py: HOME_NODE_STALE_SECONDS; terraform/dev/variables.tf: home_node_stale_seconds */
  heartbeatStaleSeconds: 90,
  /** terraform/dev/variables.tf: queue_age_wake_threshold_seconds (alarm: ApproximateAgeOfOldestMessage >= this) */
  workflowAlarmSeconds: 600,
  /** terraform/dev/variables.tf: gpu_queue_age_wake_threshold_seconds */
  gpuAlarmSeconds: 300,
  /** terraform/modules/serverless_wake/main.tf: aws_cloudwatch_metric_alarm.queue_age_wake period (1 evaluation period) */
  alarmPeriodSeconds: 60,
  /** services/ai_worker/worker.py: WORKFLOW_LEASE_SECONDS */
  workflowLeaseSeconds: 120,
  /** services/ai_worker/worker.py: GPU_LEASE_SECONDS */
  gpuLeaseSeconds: 180,
  /** services/ai_worker/worker.py: KEEPALIVE_INTERVAL_SECONDS (lease renewal + visibility extension) */
  keepaliveSeconds: 30,
  /** services/common/config.py: SQS_WAIT_TIME_SECONDS (SQS long polling; home node uses the same, contract section 4) */
  sqsWaitSeconds: 20,
  /** services/wake_lambda/handler.py: PAYLOAD_OFFLOAD_BYTES = 64 * 1024 */
  payloadOffloadKB: 64,
  /** services/common/dynamodb_job_store.py: DynamoDBJobStore ttl_days default */
  jobTtlDays: 30,
  /** Home-node README: LOCAL_MAX_CONTEXT (bigger prompts are forwarded to the cloud GPU) */
  homeMaxContext: 8192,
  /** Home-node README: every job is finished or forwarded within 480 s (contract section 4: "about 8 minutes") */
  homeBudgetSeconds: 480,
  /** terraform/modules/serverless_wake/variables.tf: job_read_throttling_rate_limit / _burst_limit (GET /jobs/{id}[/result]) */
  jobReadThrottle: { rate: 20, burst: 40 },
  /** terraform/modules/serverless_wake/variables.tf: throttling_rate_limit / _burst_limit (all other routes) */
  apiThrottle: { rate: 5, burst: 10 },
} as const;

/**
 * Placeholder durations for sample traces only. Replace with medians from real
 * recorded runs once telemetry exists (Phase C).
 */
export const SAMPLE = {
  cpBootSeconds: 55,
  podsReadySeconds: 40,
  kedaDetectSeconds: 9,
  caReactSeconds: 8,
  gpuLaunchSeconds: 28,
  ebsAttachSeconds: 14,
  nodeJoinSeconds: 22,
  modelLoadSeconds: 48,
  generationSeconds: 11,
  gpuTerminateSeconds: 35,
  cpStopSeconds: 25,
  // Home PC (sample-only placeholders until real home runs are recorded).
  /** Lease taken after the long poll returns the message. */
  homeLeaseSeconds: 0.4,
  /** Laya triage on the PC's CPU. */
  homeLayaSeconds: 1.2,
  /** Ollama loading llama3 into VRAM when it was unloaded (keep-alive 5 min, Home-node README). */
  homeModelLoadSeconds: 6,
  /** llama3 8B generation on the RTX 4070. */
  homeGenerateSeconds: 24,
  /** Laya verification on the CPU. */
  homeVerifySeconds: 1.5,
  /** S3 result, status update, message delete. */
  homeFinishSeconds: 0.6,
} as const;

/** Sample GPU start: autoscaler reaction to model ready. Must sit inside CONFIG.coldStartSeconds. */
export function gpuStartSampleSeconds(): number {
  const s = SAMPLE;
  return s.caReactSeconds + s.gpuLaunchSeconds + s.ebsAttachSeconds + s.nodeJoinSeconds + s.modelLoadSeconds;
}

/** Sample full cold start: tower boot and pods first, then KEDA notices, then the GPU start. */
export function fullColdStartSampleSeconds(): number {
  return SAMPLE.cpBootSeconds + SAMPLE.podsReadySeconds + SAMPLE.kedaDetectSeconds + gpuStartSampleSeconds();
}

/** Illustrative hourly rates used only to label sample costs. Not billed figures. */
export const SAMPLE_RATES_USD_PER_HOUR = {
  gpu: 1.0,
  controlPlane: 0.04,
} as const;

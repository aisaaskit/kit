import { CommandRegistry } from '../../core/registry.js'
import {
  GROWTH_AUDIT_SPEC,
  GROWTH_BREAKDOWN_SPEC,
  GROWTH_DIAGNOSE_SPEC,
  GROWTH_FUNNEL_SPEC,
  GROWTH_SYNC_RUN_SPEC,
  GROWTH_SYNC_STATUS_SPEC,
  handleGrowthAudit,
  handleGrowthBreakdown,
  handleGrowthDiagnose,
  handleGrowthFunnel,
  handleGrowthSyncRun,
  handleGrowthSyncStatus,
} from './audit-diagnose.js'
import {
  GROWTH_DISTRIBUTION_ADD_SPEC,
  GROWTH_DISTRIBUTION_CONTENT_FUNNEL_SPEC,
  GROWTH_DISTRIBUTION_DELETE_SPEC,
  GROWTH_DISTRIBUTION_LIST_SPEC,
  GROWTH_DISTRIBUTION_RECONCILE_SPEC,
  GROWTH_DISTRIBUTION_RETIRE_SPEC,
  GROWTH_DISTRIBUTION_SYNC_PRS_SPEC,
  GROWTH_DISTRIBUTION_VERIFY_DIRECTORIES_SPEC,
  GROWTH_DISTRIBUTION_WAKE_LEADS_SPEC,
  handleGrowthDistributionAdd,
  handleGrowthDistributionContentFunnel,
  handleGrowthDistributionDelete,
  handleGrowthDistributionList,
  handleGrowthDistributionReconcile,
  handleGrowthDistributionRetire,
  handleGrowthDistributionSyncPrs,
  handleGrowthDistributionVerifyDirectories,
  handleGrowthDistributionWakeLeads,
} from './distribution.js'
import { GROWTH_ECONOMICS_SPEC, handleGrowthEconomics } from './economics.js'
import {
  GROWTH_CHANGE_LIST_SPEC,
  GROWTH_CHANGE_LOG_SPEC,
  GROWTH_EXPERIMENT_CREATE_SPEC,
  GROWTH_EXPERIMENT_EVALUATE_SPEC,
  GROWTH_EXPERIMENT_LIST_SPEC,
  GROWTH_EXPERIMENT_STOP_SPEC,
  handleGrowthChangeList,
  handleGrowthChangeLog,
  handleGrowthExperimentCreate,
  handleGrowthExperimentEvaluate,
  handleGrowthExperimentList,
  handleGrowthExperimentStop,
} from './experiments.js'
import {
  GROWTH_PROMOTE_VIDEO_GATE_SPEC,
  GROWTH_PROMOTE_VIDEO_SPEC,
  handleGrowthPromoteVideo,
  handleGrowthPromoteVideoGate,
} from './promote/video.js'
import {
  GROWTH_PUBLISH_ADAPTERS_SPEC,
  GROWTH_PUBLISH_APPROVE_SPEC,
  GROWTH_PUBLISH_AUTO_DRAFT_SPEC,
  GROWTH_PUBLISH_CANCEL_SPEC,
  GROWTH_PUBLISH_LIST_SPEC,
  GROWTH_PUBLISH_QA_CHECK_SPEC,
  GROWTH_PUBLISH_RUN_DUE_SPEC,
  GROWTH_PUBLISH_SCHEDULE_SPEC,
  GROWTH_PUBLISH_SYNC_METRICS_SPEC,
  GROWTH_REVIEW_WEEKLY_SPEC,
  handleGrowthPublishAdapters,
  handleGrowthPublishApprove,
  handleGrowthPublishAutoDraft,
  handleGrowthPublishCancel,
  handleGrowthPublishList,
  handleGrowthPublishQaCheck,
  handleGrowthPublishRunDue,
  handleGrowthPublishSchedule,
  handleGrowthPublishSyncMetrics,
  handleGrowthReviewWeekly,
} from './publish.js'
import {
  GROWTH_EVAL_SPEC,
  GROWTH_GEO_EVOLVE_SPEC,
  GROWTH_GEO_SWEEP_SPEC,
  GROWTH_INDEXNOW_SPEC,
  GROWTH_SEO_MATRIX_SPEC,
  GROWTH_SEO_SPEC,
  GROWTH_SEO_VERIFY_SPEC,
  GROWTH_UPTIME_SPEC,
  handleGrowthEval,
  handleGrowthGeoEvolve,
  handleGrowthGeoSweep,
  handleGrowthIndexNow,
  handleGrowthSeo,
  handleGrowthSeoMatrix,
  handleGrowthSeoVerify,
  handleGrowthUptime,
} from './seo.js'

export function registerGrowthService(registry: CommandRegistry): void {
  registry.registerService('growth', 'builtin')

  // 1. growth.audit
  registry.register(GROWTH_AUDIT_SPEC, handleGrowthAudit, { service: 'growth', owner: 'builtin' })

  // 2. growth.diagnose
  registry.register(GROWTH_DIAGNOSE_SPEC, handleGrowthDiagnose, { service: 'growth', owner: 'builtin' })

  // 3. growth.breakdown
  registry.register(GROWTH_BREAKDOWN_SPEC, handleGrowthBreakdown, { service: 'growth', owner: 'builtin' })

  // 4. growth.funnel
  registry.register(GROWTH_FUNNEL_SPEC, handleGrowthFunnel, { service: 'growth', owner: 'builtin' })

  // 5. growth.economics
  registry.register(GROWTH_ECONOMICS_SPEC, handleGrowthEconomics, { service: 'growth', owner: 'builtin' })

  // 6. growth.seo
  registry.register(GROWTH_SEO_SPEC, handleGrowthSeo, { service: 'growth', owner: 'builtin' })

  // 7. growth.indexnow
  registry.register(GROWTH_INDEXNOW_SPEC, handleGrowthIndexNow, { service: 'growth', owner: 'builtin' })

  // 8. growth.change.log
  registry.register(GROWTH_CHANGE_LOG_SPEC, handleGrowthChangeLog, { service: 'growth', owner: 'builtin' })

  // 9. growth.change.list
  registry.register(GROWTH_CHANGE_LIST_SPEC, handleGrowthChangeList, { service: 'growth', owner: 'builtin' })

  // 10. growth.experiment.create
  registry.register(GROWTH_EXPERIMENT_CREATE_SPEC, handleGrowthExperimentCreate, { service: 'growth', owner: 'builtin' })

  // 11. growth.experiment.list
  registry.register(GROWTH_EXPERIMENT_LIST_SPEC, handleGrowthExperimentList, { service: 'growth', owner: 'builtin' })

  // 12. growth.experiment.evaluate
  registry.register(GROWTH_EXPERIMENT_EVALUATE_SPEC, handleGrowthExperimentEvaluate, { service: 'growth', owner: 'builtin' })

  // 13. growth.experiment.stop
  registry.register(GROWTH_EXPERIMENT_STOP_SPEC, handleGrowthExperimentStop, { service: 'growth', owner: 'builtin' })

  // 14. growth.distribution.add
  registry.register(GROWTH_DISTRIBUTION_ADD_SPEC, handleGrowthDistributionAdd, { service: 'growth', owner: 'builtin' })

  // 15. growth.distribution.list
  registry.register(GROWTH_DISTRIBUTION_LIST_SPEC, handleGrowthDistributionList, { service: 'growth', owner: 'builtin' })

  // 15a. growth.distribution.delete
  registry.register(GROWTH_DISTRIBUTION_DELETE_SPEC, handleGrowthDistributionDelete, { service: 'growth', owner: 'builtin' })

  // 15b. growth.distribution.sync_prs
  registry.register(GROWTH_DISTRIBUTION_SYNC_PRS_SPEC, handleGrowthDistributionSyncPrs, { service: 'growth', owner: 'builtin' })

  // 15c. growth.distribution.retire
  registry.register(GROWTH_DISTRIBUTION_RETIRE_SPEC, handleGrowthDistributionRetire, { service: 'growth', owner: 'builtin' })

  // 15d. growth.distribution.reconcile
  registry.register(GROWTH_DISTRIBUTION_RECONCILE_SPEC, handleGrowthDistributionReconcile, { service: 'growth', owner: 'builtin' })

  // 15e. growth.distribution.content_funnel
  registry.register(GROWTH_DISTRIBUTION_CONTENT_FUNNEL_SPEC, handleGrowthDistributionContentFunnel, { service: 'growth', owner: 'builtin' })

  // 15f. growth.distribution.verify_directories
  registry.register(GROWTH_DISTRIBUTION_VERIFY_DIRECTORIES_SPEC, handleGrowthDistributionVerifyDirectories, { service: 'growth', owner: 'builtin' })

  // 15g. growth.distribution.wake_leads
  registry.register(GROWTH_DISTRIBUTION_WAKE_LEADS_SPEC, handleGrowthDistributionWakeLeads, { service: 'growth', owner: 'builtin' })

  // 16. growth.sync.status
  registry.register(GROWTH_SYNC_STATUS_SPEC, handleGrowthSyncStatus, { service: 'growth', owner: 'builtin' })

  // 17. growth.sync.run
  registry.register(GROWTH_SYNC_RUN_SPEC, handleGrowthSyncRun, { service: 'growth', owner: 'builtin' })

  // 21. growth.seo.verify (path: growth seo-verify)
  registry.register(GROWTH_SEO_VERIFY_SPEC, handleGrowthSeoVerify, { service: 'growth', owner: 'builtin' })

  // 22. growth.eval
  registry.register(GROWTH_EVAL_SPEC, handleGrowthEval, { service: 'growth', owner: 'builtin' })

  // 23. growth.uptime
  registry.register(GROWTH_UPTIME_SPEC, handleGrowthUptime, { service: 'growth', owner: 'builtin' })

  // 24. growth.geo.evolve & growth.geo.sweep
  registry.register(GROWTH_GEO_EVOLVE_SPEC, handleGrowthGeoEvolve, { service: 'growth', owner: 'builtin' })
  registry.register(GROWTH_GEO_SWEEP_SPEC, handleGrowthGeoSweep, { service: 'growth', owner: 'builtin' })

  // 30. growth.seo.matrix (path: growth seo-matrix)
  registry.register(GROWTH_SEO_MATRIX_SPEC, handleGrowthSeoMatrix, { service: 'growth', owner: 'builtin' })

  // 31. growth.publish.* (Phase 2/3B multi-platform publishing orchestration & external metrics sync)
  registry.register(GROWTH_PUBLISH_ADAPTERS_SPEC, handleGrowthPublishAdapters, { service: 'growth', owner: 'builtin' })
  registry.register(GROWTH_PUBLISH_SCHEDULE_SPEC, handleGrowthPublishSchedule, { service: 'growth', owner: 'builtin' })
  registry.register(GROWTH_PUBLISH_LIST_SPEC, handleGrowthPublishList, { service: 'growth', owner: 'builtin' })
  registry.register(GROWTH_PUBLISH_APPROVE_SPEC, handleGrowthPublishApprove, { service: 'growth', owner: 'builtin' })
  registry.register(GROWTH_PUBLISH_CANCEL_SPEC, handleGrowthPublishCancel, { service: 'growth', owner: 'builtin' })
  registry.register(GROWTH_PUBLISH_RUN_DUE_SPEC, handleGrowthPublishRunDue, { service: 'growth', owner: 'builtin' })
  registry.register(GROWTH_PUBLISH_AUTO_DRAFT_SPEC, handleGrowthPublishAutoDraft, { service: 'growth', owner: 'builtin' })
  registry.register(GROWTH_PUBLISH_SYNC_METRICS_SPEC, handleGrowthPublishSyncMetrics, { service: 'growth', owner: 'builtin' })
  registry.register(GROWTH_PUBLISH_QA_CHECK_SPEC, handleGrowthPublishQaCheck, { service: 'growth', owner: 'builtin' })

  // 32. growth.review.weekly (Phase 3 Console weekly growth review)
  registry.register(GROWTH_REVIEW_WEEKLY_SPEC, handleGrowthReviewWeekly, { service: 'growth', owner: 'builtin' })

  // 33. growth.promote.video & growth.promote.video_gate (deterministic video render & FFprobe/FFmpeg gate)
  registry.register(GROWTH_PROMOTE_VIDEO_SPEC, handleGrowthPromoteVideo, { service: 'growth', owner: 'builtin' })
  registry.register(GROWTH_PROMOTE_VIDEO_GATE_SPEC, handleGrowthPromoteVideoGate, { service: 'growth', owner: 'builtin' })
}

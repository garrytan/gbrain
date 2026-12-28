/** Thin wrapper over @gskills/core/dormancy preserving skill-surfaced.json v1 + additive skill-activated.json sidecar. */
export {
  SURFACED_FILE,
  ACTIVATED_FILE,
  SURFACED_MAX,
  utcDay,
  readSurfaced,
  noteSurfaced,
  noteActivated,
  dormancyRecorder,
  type SurfacedRecord,
  type SurfacedRecordV2,
  type SurfacedSkillEntryV2,
  type DormancyRecorder,
} from '@gskills/core/dormancy';

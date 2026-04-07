# ActiveStorage jobs don't subclass ApplicationJob, so we patch their
# queue and priority here. This ensures image analysis/transforms get
# Priority::Admin::Waiting (20) instead of the default 0.
Rails.application.config.after_initialize do
  [
    ActiveStorage::AnalyzeJob,
    ActiveStorage::TransformJob
  ].each do |klass|
    klass.queue_as :default
    klass.priority = Priority::Admin::Waiting
  end

  # PreviewImageJob may not exist in all Rails versions
  if defined?(ActiveStorage::PreviewImageJob)
    ActiveStorage::PreviewImageJob.queue_as :default
    ActiveStorage::PreviewImageJob.priority = Priority::Admin::Waiting
  end
end

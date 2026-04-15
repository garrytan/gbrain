require "test_helper"

class HighMemoryJobTest < ActiveJob::TestCase
  class TestHeavyJob < HighMemoryJob
    def perform(id); "done-#{id}"; end
  end

  test "routes to high_memory queue" do
    assert_equal "high_memory", TestHeavyJob.new.queue_name
  end

  test "inherits ApplicationJob behaviors" do
    assert_operator TestHeavyJob.ancestors, :include?, ApplicationJob
  end

  test "migrated heavy jobs all route to high_memory" do
    [
      GenerateFeaturedImageJob,
      PreprocessWebVariantJob,
      VideoGenProcessJob,
      ProcessUploadedPdfJob,
      SynthesizeVoiceJob,
      ProcessUploadedMediaJob,
      XThreadAutoDesignJob,
      GenerateImageJob,
      ClipDownloadJob,
      MediaIngestJob,
      ImageWorkshopJob,
      XThreadDesignJob,
      MediaAnalysisJob
    ].each do |klass|
      assert_equal "high_memory", klass.new.queue_name,
        "#{klass} should route to :high_memory queue"
    end
  end

  test "queue config caps high_memory worker at 3 threads" do
    config = YAML.load_file(Rails.root.join("config/queue.yml"), aliases: true)
    %w[default staging production].each do |env|
      env_config = config[env]
      hm_worker = env_config["workers"].find { |w| Array(w["queues"]).include?("high_memory") }
      assert hm_worker, "#{env}: no worker configured for high_memory queue"
      assert_equal 3, hm_worker["threads"],
        "#{env}: high_memory worker should have 3 threads (RAM throttle)"
    end
  end

  test "wildcard worker does not catch high_memory jobs" do
    config = YAML.load_file(Rails.root.join("config/queue.yml"), aliases: true)
    %w[default staging production].each do |env|
      env_config = config[env]
      env_config["workers"].each do |worker|
        queues = Array(worker["queues"])
        next if queues == ["high_memory"]
        refute_includes queues, "*",
          "#{env}: wildcard '*' would drain high_memory jobs into the default pool"
      end
    end
  end
end

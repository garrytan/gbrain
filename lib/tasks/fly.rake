namespace :fly do
  desc "Show Fly.io setup instructions and current configuration"
  task setup: :environment do
    puts <<~SETUP
      ============================================================
      FLY.IO SETUP & CONFIGURATION
      ============================================================

      MACHINE TYPES
      -------------
      Current: performance-2x (2 CPU, 4GB RAM)

      Available performance tiers:
        performance-1x:  1 CPU,  2GB RAM
        performance-2x:  2 CPU,  4GB RAM  (current)
        performance-4x:  4 CPU,  8GB RAM
        performance-8x:  8 CPU, 16GB RAM
        performance-16x: 16 CPU, 32GB RAM

      To scale:
        fly scale vm performance-4x --process-group worker

      WORKER CONCURRENCY
      ------------------
      Solid Queue config (config/queue.yml):
        - processes: JOB_CONCURRENCY env var (default: 1)
        - threads: 3 per process

      Current: #{ENV.fetch('JOB_CONCURRENCY', '1')} process(es) × 3 threads = #{ENV.fetch('JOB_CONCURRENCY', '1').to_i * 3} concurrent jobs

      To increase concurrency:
        fly secrets set JOB_CONCURRENCY=2

      Recommended settings by machine:
        performance-1x: JOB_CONCURRENCY=1 (3 jobs)
        performance-2x: JOB_CONCURRENCY=2 (6 jobs)
        performance-4x: JOB_CONCURRENCY=4 (12 jobs)

      USEFUL COMMANDS
      ---------------
      Deploy:
        fly deploy

      SSH into worker:
        bin/fly-worker
        # or: fly ssh console -a garryslist --process-group worker

      Check logs:
        fly logs -a garryslist

      Run rake task on production:
        fly ssh console -a garryslist -C "bin/rails x:ingest"

      Check Solid Queue status:
        fly ssh console -a garryslist -C "bin/rails runner 'puts SolidQueue::Job.where(finished_at: nil).count'"

      DATABASE
      --------
      Connect to production DB:
        fly postgres connect -a garryslist-db

      SECRETS
      -------
      List secrets:
        fly secrets list

      Set a secret:
        fly secrets set KEY=value

      Current secrets needed:
        - DATABASE_URL (auto-set by Fly Postgres)
        - RAILS_MASTER_KEY
        - X_BEARER_TOKEN (Twitter API)
        - OPENAI_API_KEY
        - ANTHROPIC_API_KEY
        - FIRECRAWL_API_KEY
        - AWS_ACCESS_KEY_ID
        - AWS_SECRET_ACCESS_KEY
        - AWS_REGION
        - S3_BUCKET

    SETUP
  end

  desc "Show current Fly.io machine status"
  task status: :environment do
    puts "Checking Fly.io status..."
    system("fly status -a garryslist")
    puts "\nMachines:"
    system("fly machines list -a garryslist")
  end
end

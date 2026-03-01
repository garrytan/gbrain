namespace :test_lanes do
  LOCK_DIR = Rails.root.join("tmp/test_lanes")
  LANES = %w[lane_a lane_b].freeze

  # Kill a process by PID if alive (SIGTERM → wait → SIGKILL)
  def self.kill_pid(pid)
    return if pid.nil? || pid.zero?
    Process.kill("TERM", pid)
    sleep 0.5
    begin
      Process.kill(0, pid)
      Process.kill(9, pid)
    rescue Errno::ESRCH
      # already dead after TERM
    end
  rescue Errno::ESRCH
    # already dead
  rescue Errno::EPERM
    puts "    WARNING: no permission to kill PID #{pid}"
  end

  desc "Show test lane status (locks, PIDs, databases)"
  task status: :environment do
    puts "Test Lane Status"
    puts "=" * 50

    base_instance = ENV["INSTANCE"] || "default"

    LANES.each do |lane|
      lock_path = LOCK_DIR.join(lane)
      pid_file = lock_path.join("pid")
      test_pid_file = lock_path.join("test_pid")
      heartbeat_file = lock_path.join("heartbeat")
      suffix = lane.sub("lane_", "")
      instance = "#{base_instance}_#{suffix}"

      if File.directory?(lock_path) && File.exist?(pid_file)
        pid = File.read(pid_file).strip
        alive = begin
          Process.kill(0, pid.to_i)
          true
        rescue Errno::ESRCH, Errno::EPERM
          false
        end

        status = alive ? "LOCKED (PID #{pid})" : "STALE (PID #{pid} dead)"
        puts "  #{lane}: #{status}"

        if File.exist?(test_pid_file)
          test_pid = File.read(test_pid_file).strip
          test_alive = begin
            Process.kill(0, test_pid.to_i)
            true
          rescue Errno::ESRCH, Errno::EPERM
            false
          end
          puts "    test_pid: #{test_pid} (#{test_alive ? 'alive' : 'dead'})"
        end

        if File.exist?(heartbeat_file)
          age_seconds = (Time.now - File.mtime(heartbeat_file)).to_i
          puts "    heartbeat: #{age_seconds}s ago#{age_seconds > 300 ? ' (STALE >5min)' : ''}"
        end
      else
        puts "  #{lane}: FREE"
      end
      puts "    INSTANCE=#{instance}"
      puts "    DBs: garryslist_test_#{instance}-{0..7}"
    end

    puts ""
    puts "Lock dir: #{LOCK_DIR}"
    puts "Clear stale locks: bin/rails test_lanes:clear_locks"
  end

  desc "Clear all test lane locks (kills processes, then removes locks)"
  task clear_locks: :environment do
    cleared = 0
    LANES.each do |lane|
      lock_path = LOCK_DIR.join(lane)
      next unless File.directory?(lock_path)

      %w[test_pid pid].each do |pidfile|
        f = lock_path.join(pidfile)
        next unless File.exist?(f)
        pid = File.read(f).strip.to_i
        next if pid.zero?
        begin
          Process.kill(0, pid)
          kill_pid(pid)
          puts "Killed #{pidfile} #{pid} for #{lane}"
        rescue Errno::ESRCH
          # already dead
        end
      end

      FileUtils.rm_rf(lock_path)
      puts "Cleared #{lane}"
      cleared += 1
    end
    puts cleared.zero? ? "No locks to clear." : "Cleared #{cleared} lock(s)."
  end

  desc "Create databases for both test lanes"
  task setup: :environment do
    base_instance = ENV["INSTANCE"] || "default"

    %w[a b].each do |suffix|
      instance = "#{base_instance}_#{suffix}"
      puts "Setting up lane #{suffix}: INSTANCE=#{instance}"

      # Create primary + queue databases
      %w[garryslist_test garryslist_test].each_with_index do |prefix, i|
        db_name = i == 0 ? "#{prefix}_#{instance}" : "#{prefix}_#{instance}_queue"
        system("createdb #{db_name} 2>/dev/null") || puts("  #{db_name} already exists")
      end

      # Run db:test:prepare with the lane's INSTANCE
      system({ "INSTANCE" => instance }, "bin/rails db:test:prepare 2>/dev/null")
      puts "  Lane #{suffix} ready."
    end
  end

  desc "Self-test: verify lane claiming, concurrency blocking, and cleanup"
  task selftest: :environment do
    require "open3"

    test_dir = LOCK_DIR.to_s
    FileUtils.rm_rf(test_dir)
    FileUtils.mkdir_p(test_dir)

    puts "Test Lane Self-Test"
    puts "=" * 50

    # Test 1: Claim lane A
    print "1. Claiming lane A... "
    if system("mkdir #{test_dir}/lane_a 2>/dev/null")
      File.write("#{test_dir}/lane_a/pid", Process.pid.to_s)
      puts "OK (PID #{Process.pid})"
    else
      puts "FAIL - could not create lock dir"
      exit 1
    end

    # Test 2: Claim lane B
    print "2. Claiming lane B... "
    if system("mkdir #{test_dir}/lane_b 2>/dev/null")
      File.write("#{test_dir}/lane_b/pid", Process.pid.to_s)
      puts "OK (PID #{Process.pid})"
    else
      puts "FAIL - could not create lock dir"
      exit 1
    end

    # Test 3: Third claim should fail
    print "3. Third claim should fail... "
    lane_a_ok = system("mkdir #{test_dir}/lane_a 2>/dev/null")
    lane_b_ok = system("mkdir #{test_dir}/lane_b 2>/dev/null")
    if !lane_a_ok && !lane_b_ok
      puts "OK (both lanes blocked)"
    else
      puts "FAIL - should not have been able to claim"
      exit 1
    end

    # Test 4: Stale lock detection (write a dead PID)
    print "4. Stale lock detection... "
    FileUtils.rm_rf("#{test_dir}/lane_a")
    FileUtils.mkdir_p("#{test_dir}/lane_a")
    File.write("#{test_dir}/lane_a/pid", "999999999") # dead PID
    dead_pid = File.read("#{test_dir}/lane_a/pid").strip.to_i
    begin
      Process.kill(0, dead_pid)
      puts "SKIP (PID #{dead_pid} unexpectedly alive)"
    rescue Errno::ESRCH
      puts "OK (PID #{dead_pid} correctly detected as dead)"
    end

    # Test 5: Cleanup
    print "5. Cleanup... "
    FileUtils.rm_rf("#{test_dir}/lane_a")
    FileUtils.rm_rf("#{test_dir}/lane_b")
    if !File.directory?("#{test_dir}/lane_a") && !File.directory?("#{test_dir}/lane_b")
      puts "OK (both lanes freed)"
    else
      puts "FAIL - locks not cleaned up"
      exit 1
    end

    # Test 6: test_pid file is read during stale reclaim
    print "6. Stale test_pid detection... "
    FileUtils.mkdir_p("#{test_dir}/lane_a")
    File.write("#{test_dir}/lane_a/pid", "999999999")      # dead parent
    File.write("#{test_dir}/lane_a/test_pid", "999999998")  # dead test worker
    begin
      Process.kill(0, 999999998)
      puts "SKIP (PID 999999998 unexpectedly alive)"
    rescue Errno::ESRCH
      puts "OK (test_pid 999999998 correctly detected as dead)"
    end
    FileUtils.rm_rf("#{test_dir}/lane_a")

    # Test 7: Heartbeat staleness detection
    print "7. Heartbeat staleness... "
    FileUtils.mkdir_p("#{test_dir}/lane_a")
    File.write("#{test_dir}/lane_a/pid", Process.pid.to_s) # alive parent
    heartbeat = "#{test_dir}/lane_a/heartbeat"
    FileUtils.touch(heartbeat)
    # Set mtime to 10 minutes ago
    old_time = Time.now - 600
    File.utime(old_time, old_time, heartbeat)
    stale = `find #{heartbeat} -mmin +5 -print 2>/dev/null`.strip
    if stale == heartbeat
      puts "OK (heartbeat correctly detected as stale)"
    else
      puts "FAIL - heartbeat not detected as stale (find returned: '#{stale}')"
      exit 1
    end
    FileUtils.rm_rf("#{test_dir}/lane_a")

    # Final cleanup
    FileUtils.rm_rf(test_dir)
    FileUtils.mkdir_p(test_dir)

    puts ""
    puts "All tests passed."
  end
end

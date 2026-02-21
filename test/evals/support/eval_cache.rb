# Shared eval cache helpers — used by all eval test suites.
#
# Cache location: ~/.garryslist_eval_cache/ (shared across Conductor workspaces/worktrees)
# Cache keys are content-based (prompt SHA), so results are valid across worktrees.
#
# Env vars:
#   EVAL_CACHE=0         — disable caching for this run (on by default)
#   EVAL_CACHE_CLEAR=1   — clear all cached results before running
module EvalCache
  CACHE_DIR = Pathname.new(Dir.home).join(".garryslist_eval_cache")

  module_function

  def enabled?
    ENV["EVAL_CACHE"] != "0"
  end

  def cache_dir
    CACHE_DIR
  end

  # Call at start of each eval suite's setup. Clears cache if EVAL_CACHE_CLEAR=1.
  def maybe_clear!
    return unless ENV["EVAL_CACHE_CLEAR"] == "1"

    clear_all!
    puts "[EVAL CACHE] Cleared all cached results from #{CACHE_DIR}"
  end

  def clear_all!
    Dir.glob(CACHE_DIR.join("**/*.json")).each do |f|
      File.delete(f)
    rescue Errno::ENOENT
      # Already deleted by parallel process — safe to ignore
    end
  end

  # Compute a SHA from the contents of multiple source files.
  # Returns an 8-char hex string. Changes to ANY listed file invalidate the cache.
  def files_sha(file_paths)
    content = file_paths.map do |f|
      File.read(Rails.root.join(f))
    rescue Errno::ENOENT
      ""
    end.join
    Digest::SHA256.hexdigest(content)[0..7]
  end
end

namespace :eval do
  desc "List eval results on S3 for a label (defaults to current branch)"
  task :list, [:label] => :environment do |_, args|
    label = args[:label] || EvalResultStorage.auto_label
    keys = EvalResultStorage.list(label)
    puts "#{keys.count} results for '#{label}':"
    keys.each { |k| puts "  #{k}" }
  end

  desc "Compare latest eval results between two labels"
  task :compare, [:label_a, :label_b] => :environment do |_, args|
    abort "Usage: bin/rails 'eval:compare[label_a,label_b]'" unless args[:label_a] && args[:label_b]

    a = EvalResultStorage.latest(args[:label_a])
    b = EvalResultStorage.latest(args[:label_b])
    abort "No results for '#{args[:label_a]}'" unless a
    abort "No results for '#{args[:label_b]}'" unless b

    puts "Comparing #{args[:label_a]} vs #{args[:label_b]}:"
    puts "  #{args[:label_a]}: SHA #{a['git_sha'] || 'unknown'}, branch #{a['git_branch'] || 'unknown'}"
    puts "  #{args[:label_b]}: SHA #{b['git_sha'] || 'unknown'}, branch #{b['git_branch'] || 'unknown'}"
    puts "=" * 60

    scores_a = aggregate_eval_scores(a)
    scores_b = aggregate_eval_scores(b)

    (scores_a.keys | scores_b.keys).sort.each do |criterion|
      sa = scores_a[criterion]
      sb = scores_b[criterion]
      delta = sb && sa ? (sb - sa).round(3) : "N/A"
      arrow = delta.is_a?(Numeric) ? (delta > 0 ? "\u2191" : delta < 0 ? "\u2193" : "=") : "?"
      puts "  #{criterion.to_s.ljust(30)} #{sa&.round(3) || 'N/A'} \u2192 #{sb&.round(3) || 'N/A'}  #{arrow} #{delta}"
    end
  end
end

def aggregate_eval_scores(results)
  all_scores = {}
  (results["all_results"] || []).each do |r|
    (r["judge_scores"] || {}).each do |criterion, score|
      (all_scores[criterion] ||= []) << score
    end
  end
  all_scores.transform_values { |scores| scores.sum / scores.size.to_f }
end

require_relative "../eval_baseline_generator"

namespace :eval do
  desc "Generate baselines markdown doc from eval results. Usage: bin/rails eval:baselines[date]"
  task :baselines, [:date] => :environment do |_, args|
    date = args[:date] || Date.current.to_s
    label = ENV["EVAL_LABEL"] || EvalResultStorage.auto_label

    puts "Generating baselines for label '#{label}', date #{date}..."
    generator = EvalBaselineGenerator.new(date: date, label: label)
    output_path = generator.generate!
    puts "Done: #{output_path}"
  end
end

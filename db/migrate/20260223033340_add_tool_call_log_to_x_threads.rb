class AddToolCallLogToXThreads < ActiveRecord::Migration[8.1]
  def change
    add_column :x_threads, :tool_call_log, :jsonb, default: {}
  end
end

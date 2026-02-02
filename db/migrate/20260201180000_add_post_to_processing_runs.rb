class AddPostToProcessingRuns < ActiveRecord::Migration[8.0]
  def change
    # ProcessingRun tracks both ProcessJob (XPosts) and PostReingestJob (Posts)
    # x_post_id already exists; add post_id for reingest jobs
    add_reference :processing_runs, :post, foreign_key: true, null: true
  end
end

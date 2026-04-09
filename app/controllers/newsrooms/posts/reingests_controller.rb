module Newsrooms
  module Posts
    class ReingestsController < Newsrooms::Posts::RegenerationsController
      permit roles: [:editor, :admin]
      before_action :set_post

      def create
        enqueue_generation_job!(
          job_class: PostReingestJob,
          initial_status: :reingesting,
          async_type_prefix: "reingesting",
          async_type_lfg_mega: "lfg_mega_reingest_a",
          notice: "Reingest started...",
          extra_status_fields: { status: :draft, display_date: Time.current }
        )
      end
    end
  end
end

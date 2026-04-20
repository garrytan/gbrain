module Newsrooms
  module Posts
    class RegenerationsController < Newsrooms::BaseController
      include GenerationStalenessDetector
      include PostStaleJobDetection

      permit roles: [:editor, :admin]
      before_action :set_post

      def create
        enqueue_generation_job!(
          job_class: PostRegenerationJob,
          initial_status: :generating,
          async_type_prefix: "regenerating",
          async_type_lfg_mega: "lfg_mega_regen_a",
          notice: "Regeneration started..."
        ) do |updates|
          updates[:display_date] = Time.current if @post.draft?
        end
      end

      def show
        clear_stale_async_job!(@post)

        processing_run = @post.processing_runs.order(created_at: :desc).first

        render json: {
          status: @post.generation_status,
          updated_at: @post.updated_at.iso8601,
          async_job_started_at: @post.async_job_started_at&.iso8601,
          async_job_type: @post.async_job_type,
          step: step_info(@post.generation_status, async_job_type: @post.async_job_type),
          processing_run: processing_run ? {
            work_items_total: processing_run.work_items_total,
            work_items_success: processing_run.work_items_success,
            work_items_failed: processing_run.work_items_failed,
            current_step_detail: processing_run.current_step_detail
          } : nil
        }
      end

      private

      REGEN_PHASES = {
        "phase_1_research" => "Researching",
        "phase_2_write" => "Writing",
        "phase_3_source_audit" => "Auditing sources",
      }.freeze

      REINGEST_STEPS = {
        "step_1_urls" => "Processing URLs",
        "step_2_discovery" => "Discovering content",
        "step_3_parallel_io" => "Fetching content",
      }.freeze

      STEP_CONFIGS = {
        "regenerating" => {
          steps: REGEN_PHASES.map { |k, v| [k, v] },
          transitional: { "generating" => 0 },
        },
        "regenerating_mega" => {
          steps: [["comparing_versions", "Comparing versions"]] + REGEN_PHASES.map { |k, v| [k, v] },
          transitional: { "generating" => 1 },
        },
        "regenerating_revise" => {
          steps: [
            ["phase_1_research", "Enhancing outline"],
            ["phase_2_write", "Revising draft"],
            ["phase_3_source_audit", "Auditing sources"],
          ],
          transitional: { "generating" => 0 },
        },
        "regenerating_revise_upgrade" => {
          steps: [
            ["phase_2_write", "Upgrading draft"],
            ["phase_3_source_audit", "Auditing sources"],
          ],
          transitional: { "generating" => 0 },
        },
        "reingesting" => {
          steps: REINGEST_STEPS.map { |k, v| [k, v] } + REGEN_PHASES.map { |k, v| [k, v] },
          transitional: { "reingesting" => 0, "step_4_generation" => 3, "generating" => 3 },
        },
        "reingesting_mega" => {
          steps: REINGEST_STEPS.map { |k, v| [k, v] } + [["comparing_versions", "Comparing versions"]] + REGEN_PHASES.map { |k, v| [k, v] },
          transitional: { "reingesting" => 0, "step_4_generation" => 3, "generating" => 4 },
        },
        "lfg_mega_regen_a" => {
          steps: REGEN_PHASES.map { |k, v| [k, "Part A: #{v}"] },
          total_override: 7,
          transitional: { "generating" => 0 },
        },
        "lfg_mega_regen_b" => {
          steps: [["comparing_versions", "Part B: Comparing versions"]] + REGEN_PHASES.map { |k, v| [k, "Part B: #{v}"] },
          total_override: 7,
          offset: 3,
          transitional: { "generating" => 1 },
        },
        "lfg_mega_reingest_a" => {
          steps: REINGEST_STEPS.map { |k, v| [k, "Part A: #{v}"] } + REGEN_PHASES.map { |k, v| [k, "Part A: #{v}"] },
          total_override: 10,
          transitional: { "reingesting" => 0, "step_4_generation" => 3, "generating" => 3 },
        },
        "lfg_mega_reingest_b" => {
          steps: [["comparing_versions", "Part B: Comparing versions"]] + REGEN_PHASES.map { |k, v| [k, "Part B: #{v}"] },
          total_override: 10,
          offset: 6,
          transitional: { "generating" => 1 },
        },
        "writer_edit" => {
          steps: [],
          transitional: { "generating" => 0 },
          dynamic_writer_step: true,
        },
      }.freeze

      def step_info(status, async_job_type:)
        config = STEP_CONFIGS[async_job_type]
        return nil unless config

        steps = config[:steps]
        total = config[:total_override] || steps.size
        offset = config[:offset] || 0

        if config[:dynamic_writer_step]
          if status&.match?(/\Awriter_step_(\d+)_of_(\d+)\z/)
            match = status.match(/\Awriter_step_(\d+)_of_(\d+)\z/)
            step_num, step_total = match[1].to_i, match[2].to_i
            return { number: step_num, total: step_total, label: "Applying edit #{step_num} of #{step_total}" }
          end

          # Prelude before the first writer_step_N arrives. `steps` is empty
          # for dynamic_writer_step configs, so return a synthetic step instead
          # of indexing into it.
          return { number: 1, total: nil, label: "Starting edits..." } if config[:transitional]&.key?(status)

          return nil
        end

        step_index = steps.index { |key, _| key == status }
        step_index ||= config[:transitional]&.dig(status)
        return nil unless step_index

        step = steps[step_index]
        return nil unless step

        { number: step_index + 1 + offset, total: total, label: step[1] }
      end

      def enqueue_generation_job!(job_class:, initial_status:, async_type_prefix:, async_type_lfg_mega:, notice:, extra_status_fields: {})
        unless @post.can_regenerate?
          message = "Cannot regenerate manual posts"
          respond_to do |format|
            format.json { render json: { error: message }, status: :unprocessable_entity }
            format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: message }
          end
          return
        end

        previous_status = @post.generation_status
        previous_post_status = @post.status

        updates = {
          generation_status: initial_status,
          async_job_type: async_type_prefix,
          async_job_started_at: Time.current
        }.merge(extra_status_fields)
        updates[:user_prompt] = params[:user_prompt] if params[:user_prompt].present?

        if params.key?(:voice_id)
          updates[:writing_voice_id] = params[:voice_id].present? ? params[:voice_id].to_i : nil
        end
        if params.key?(:context_id)
          updates[:writing_context_id] = params[:context_id].present? ? params[:context_id].to_i : nil
        end

        yield updates if block_given?

        @post.update!(updates)

        tier = params[:tier] || "quick"
        thinking_mode = tier.in?(%w[lfg mega lfg_mega revise]) ? "max_thinking" : "standard"
        synthesis = tier == "mega"
        revise = tier == "revise"
        chain_next = tier == "lfg_mega" ? :mega : nil

        if synthesis && @post.post_versions.count < 1
          respond_to do |format|
            format.json { render json: { error: "Need at least 1 past version for synthesis" }, status: :unprocessable_entity }
            format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Need at least 1 past version for MEGA ULTRA LFG" }
          end
          return
        end

        if revise && !@post.generated_at.present?
          respond_to do |format|
            format.json { render json: { error: "Need existing generated content for revise" }, status: :unprocessable_entity }
            format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Need existing generated content for Revise" }
          end
          return
        end

        async_type = case tier
        when "mega"      then "#{async_type_prefix}_mega"
        when "lfg_mega"  then async_type_lfg_mega
        when "revise"    then @post.user_prompt.present? ? "#{async_type_prefix}_revise" : "#{async_type_prefix}_revise_upgrade"
        else                  async_type_prefix
        end
        @post.update!(async_job_type: async_type)

        skip_discovery = params[:skip_discovery].present? && ActiveModel::Type::Boolean.new.cast(params[:skip_discovery])

        begin
          job_class.perform_later(@post.id, thinking_mode: thinking_mode, synthesis: synthesis, chain_next: chain_next, skip_discovery: skip_discovery, revise: revise)
        rescue => e
          rollback = { generation_status: previous_status, async_job_type: nil, async_job_started_at: nil }
          rollback[:status] = previous_post_status if extra_status_fields.key?(:status)
          @post.update!(rollback)
          raise
        end

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: notice }
        end
      end
    end
  end
end

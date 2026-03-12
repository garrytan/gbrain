# frozen_string_literal: true

module Admin
  module Odo
    class VoicesController < BaseController
      before_action :set_odo_user
      before_action :set_voice, only: [:show, :edit, :update, :destroy, :extract, :activate, :archive,
                                       :add_sources, :extraction_status, :synthesize, :remove_source,
                                       :toggle_source, :discover_articles, :add_discovered, :upload_zip,
                                       :resynthesize]

      def index
        @voices = @odo_user.writing_voices.order(is_primary: :desc, created_at: :desc)
      end

      def show
      end

      def new
        @voice = @odo_user.writing_voices.build(status: "draft")
      end

      def create
        @voice = @odo_user.writing_voices.build(voice_params)
        if @voice.save
          if params[:extract_after_create] == "1"
            @voice.update!(status: "extracting")
            redirect_to admin_odo_user_voice_path(@odo_user, @voice),
                        notice: "Voice created. Add writing samples below."
          else
            redirect_to admin_odo_user_voice_path(@odo_user, @voice), notice: "Voice created."
          end
        else
          render :new, status: :unprocessable_entity
        end
      end

      def edit
      end

      def update
        if @voice.update(voice_params)
          respond_to do |format|
            format.html { redirect_to admin_odo_user_voice_path(@odo_user, @voice), notice: "Voice updated." }
            format.json { render json: { status: "ok" } }
          end
        else
          respond_to do |format|
            format.html { render :edit, status: :unprocessable_entity }
            format.json { render json: { errors: @voice.errors.full_messages }, status: :unprocessable_entity }
          end
        end
      end

      def destroy
        @voice.destroy
        redirect_to admin_odo_user_voices_path(@odo_user), notice: "Voice deleted."
      end

      def extract
        @voice.update!(status: "extracting") if @voice.draft?
        redirect_to admin_odo_user_voice_path(@odo_user, @voice), notice: "Extraction wizard started. Add writing samples below."
      end

      def add_sources
        sources = VoiceSampleIngester.new(@voice, params[:samples_text]).ingest!
        redirect_to admin_odo_user_voice_path(@odo_user, @voice),
                    notice: "#{sources.length} source(s) added and queued for analysis."
      rescue VoiceSampleIngester::IngestError => e
        redirect_to admin_odo_user_voice_path(@odo_user, @voice), alert: e.message
      end

      def extraction_status
        bundle = @voice.extraction_bundle
        unless bundle
          return render json: { voice_status: @voice.status, sources: [], all_analyzed: false,
                               discovery_status: @voice.discovery_status, discovery_results: @voice.discovery_results }
        end

        items = bundle.content_bundle_items.includes(:content_source).order(:position)
        sources = items.map do |item|
          src = item.content_source
          analyzed = src.metadata&.dig("voice_analysis").present?
          display_title = src.title.presence || src.source_url.truncate(80)
          # Fix generic "URL: domain" titles — show the path to distinguish sources
          if display_title.start_with?("URL: ") && src.source_url.present?
            uri = URI.parse(src.source_url) rescue nil
            display_title = uri ? "#{uri.host}#{uri.path}".truncate(80) : display_title
          end
          {
            id: src.id,
            title: display_title,
            source_url: src.source_url,
            status: analyzed ? "analyzed" : (src.crawl_crawl_error? ? "error" : "pending"),
            word_count: src.word_count,
            included: item.included,
            error_message: src.crawl_crawl_error? ? src.last_error : nil,
            signature_phrases: analyzed ? Array.wrap(src.metadata.dig("voice_analysis", "signature_phrases")).first(3) : []
          }
        end

        all_analyzed = sources.any? && sources.all? { |s| s[:status] == "analyzed" }
        included_count = sources.count { |s| s[:included] }
        synthesis_started_at = @voice.synthesizing? ? @voice.updated_at.iso8601(3) : nil
        render json: { voice_status: @voice.status, sources: sources, all_analyzed: all_analyzed,
                       included_count: included_count,
                       synthesis_started_at: synthesis_started_at,
                       discovery_status: @voice.discovery_status,
                       discovery_results: @voice.discovery_results }
      end

      def synthesize
        bundle = @voice.extraction_bundle
        items = bundle&.content_bundle_items&.includes(:content_source) || []
        sources = items.map(&:content_source).compact
        analyzed = sources.select { |s| s.metadata&.dig("voice_analysis").present? }

        if sources.empty?
          return redirect_to admin_odo_user_voice_path(@odo_user, @voice), alert: "No sources to synthesize from."
        end

        unless analyzed.length == sources.length
          return redirect_to admin_odo_user_voice_path(@odo_user, @voice),
                             alert: "Not all sources are analyzed yet (#{analyzed.length}/#{sources.length})."
        end

        if @voice.synthesizing?
          return redirect_to admin_odo_user_voice_path(@odo_user, @voice),
                             notice: "Synthesis already in progress."
        end

        @voice.update!(status: "synthesizing")
        SynthesizeVoiceJob.perform_later(@voice.id)
        redirect_to admin_odo_user_voice_path(@odo_user, @voice),
                    notice: "Voice synthesis started. This may take a minute."
      end

      def remove_source
        bundle = @voice.extraction_bundle
        item = bundle&.content_bundle_items&.find_by(content_source_id: params[:source_id])
        item&.destroy
        redirect_back fallback_location: admin_odo_user_voice_path(@odo_user, @voice),
                      notice: "Source removed."
      end

      def toggle_source
        bundle = @voice.extraction_bundle
        unless bundle
          return render json: { error: "No sources yet" }, status: :unprocessable_entity
        end

        item = bundle.content_bundle_items
          .joins(:content_source).where(content_sources: { id: params[:source_id] }).first!
        item.update!(included: !item.included)
        render json: { included: item.included }
      end

      def discover_articles
        source = params[:search_source] || "exa"
        @voice.update!(discovery_status: "searching", discovery_results: nil)
        DiscoverArticlesJob.perform_later(@voice.id, source)
        render json: { status: "searching" }
      end

      def add_discovered
        urls = Array(params[:urls]).select(&:present?)
        return render(json: { error: "No URLs provided" }, status: :unprocessable_entity) if urls.empty?

        sources = VoiceSampleIngester.new(@voice, urls.join("\n")).ingest!
        source_data = sources.map do |src|
          { id: src.id, title: src.title.presence || src.source_url.to_s.truncate(80), url: src.source_url, status: "pending" }
        end
        render json: { added: sources.length, sources: source_data }
      rescue VoiceSampleIngester::IngestError => e
        render json: { error: e.message }, status: :unprocessable_entity
      end

      def upload_zip
        file = params[:zip_file]
        return redirect_to(admin_odo_user_voice_path(@odo_user, @voice), alert: "No file selected") unless file

        sources = VoiceSampleIngester.new(@voice).ingest_zip!(file)
        redirect_to admin_odo_user_voice_path(@odo_user, @voice),
                    notice: "#{sources.length} file(s) extracted and queued for analysis."
      rescue VoiceSampleIngester::IngestError => e
        redirect_to admin_odo_user_voice_path(@odo_user, @voice), alert: e.message
      end

      def resynthesize
        bundle = @voice.extraction_bundle
        included_items = bundle&.content_bundle_items&.where(included: true)&.includes(:content_source)
        analyzed = included_items&.select { |i| i.content_source.metadata&.dig("voice_analysis").present? }

        if analyzed.blank? || analyzed.empty?
          return redirect_to admin_odo_user_voice_path(@odo_user, @voice),
                             alert: "Select at least 1 analyzed source to re-synthesize."
        end

        @voice.update!(status: "synthesizing")
        SynthesizeVoiceJob.perform_later(@voice.id)
        redirect_to admin_odo_user_voice_path(@odo_user, @voice),
                    notice: "Re-synthesis started. Voice will return to draft for re-activation."
      end

      def activate
        if @voice.update(status: "active")
          redirect_to admin_odo_user_voice_path(@odo_user, @voice), notice: "Voice activated."
        else
          redirect_to admin_odo_user_voice_path(@odo_user, @voice), alert: @voice.errors.full_messages.join(", ")
        end
      end

      def archive
        @voice.archive!
        redirect_to admin_odo_user_voices_path(@odo_user), notice: "Voice archived."
      end

      private

      def set_voice
        @voice = @odo_user.writing_voices.find(params[:id])
      end

      def voice_params
        permitted = params.require(:writing_voice).permit(
          :name, :status, :is_primary, :voice_guide, :edge_case_guidance,
          :banned_phrases_text, :banned_vocabulary_text,
          :writer_name, :writer_aliases_text, :writer_x_username, :synthesis_instructions,
          voice_dna: {}, voice_dna_lists: {}, channel_voices: {},
          vocabulary_rules: {}, voice_trait_schema: {}
        )

        # Parse writer_aliases from comma-separated text
        if permitted.key?(:writer_aliases_text)
          permitted[:writer_aliases] = permitted.delete(:writer_aliases_text).to_s.split(",").map(&:strip).reject(&:blank?)
        end

        # Merge voice_dna scalar fields with list fields (parsed from one-per-line textareas)
        if permitted[:voice_dna].present? || permitted[:voice_dna_lists].present?
          dna = (permitted.delete(:voice_dna) || {}).to_h
          lists = (permitted.delete(:voice_dna_lists) || {}).to_h
          lists.each { |k, v| dna[k] = v.to_s.split("\n").map(&:strip).reject(&:blank?) }
          # Preserve author_name from existing record
          dna["author_name"] = @voice&.voice_dna&.dig("author_name") if @voice&.voice_dna&.dig("author_name")
          permitted[:voice_dna] = dna
        end

        # Parse banned phrases/vocabulary from one-per-line textareas
        if permitted.key?(:banned_phrases_text)
          permitted[:banned_phrases] = permitted.delete(:banned_phrases_text).to_s.split("\n").map(&:strip).reject(&:blank?)
        end
        if permitted.key?(:banned_vocabulary_text)
          permitted[:banned_vocabulary] = permitted.delete(:banned_vocabulary_text).to_s.split("\n").map(&:strip).reject(&:blank?)
        end

        permitted
      end
    end
  end
end

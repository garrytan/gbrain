# frozen_string_literal: true

module Admin
  module Odo
    class VoicesController < BaseController
      before_action :set_odo_user
      before_action :set_voice, only: [:show, :edit, :update, :destroy, :extract, :activate, :archive]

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
          redirect_to admin_odo_user_voice_path(@odo_user, @voice), notice: "Voice created."
        else
          render :new, status: :unprocessable_entity
        end
      end

      def edit
      end

      def update
        if @voice.update(voice_params)
          redirect_to admin_odo_user_voice_path(@odo_user, @voice), notice: "Voice updated."
        else
          render :edit, status: :unprocessable_entity
        end
      end

      def destroy
        @voice.destroy
        redirect_to admin_odo_user_voices_path(@odo_user), notice: "Voice deleted."
      end

      def extract
        # TODO: Kick off voice extraction wizard (VoiceExtractionService)
        redirect_to admin_odo_user_voice_path(@odo_user, @voice), notice: "Extraction started."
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
          voice_dna: {}, voice_dna_lists: {}, channel_voices: {},
          vocabulary_rules: {}, voice_trait_schema: {}
        )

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

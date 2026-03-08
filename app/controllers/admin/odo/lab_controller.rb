# frozen_string_literal: true

module Admin
  module Odo
    class LabController < BaseController
      def show
        @voices = WritingVoice.active.includes(:user).order(:name)
        @contexts = WritingContext.ordered
        @recent_runs = VoiceLabRun.recent.limit(10).includes(:writing_voice, :writing_context)
      end

      def generate
        # TODO: Wire up VoiceLabService for parallel generation + scoring
        voice = WritingVoice.active.find(params[:voice_id])
        context = params[:context_id].present? ? WritingContext.find(params[:context_id]) : nil
        model_tier = params[:model_tier] || "fast"
        concept = params[:concept]

        run = VoiceLabRun.create!(
          user: current_user,
          writing_voice: voice,
          writing_context: context,
          model_tier: model_tier,
          concept: concept,
          output_title: "Generation pending...",
          output_body: "Generation not yet implemented."
        )

        redirect_to admin_odo_lab_path, notice: "Lab run ##{run.id} created (generation pending)."
      end
    end
  end
end

# frozen_string_literal: true

module Admin
  module Odo
    class ContextsController < BaseController
      before_action :set_odo_user
      before_action :set_context, only: [:show, :edit, :update, :destroy, :clone_context]

      def index
        @contexts = WritingContext.for_user(@odo_user).ordered
      end

      def show
      end

      def new
        @context = WritingContext.new(user: @odo_user)
      end

      def create
        @context = WritingContext.new(context_params.merge(user: @odo_user))
        if @context.save
          redirect_to admin_odo_user_context_path(@odo_user, @context), notice: "Context created."
        else
          render :new, status: :unprocessable_entity
        end
      end

      def edit
      end

      def update
        if @context.global?
          redirect_to admin_odo_user_contexts_path(@odo_user), alert: "Global contexts cannot be edited here." and return
        end
        if @context.update(context_params)
          redirect_to admin_odo_user_context_path(@odo_user, @context), notice: "Context updated."
        else
          render :edit, status: :unprocessable_entity
        end
      end

      def destroy
        if @context.global?
          redirect_to admin_odo_user_contexts_path(@odo_user), alert: "Global contexts cannot be deleted here." and return
        end
        @context.destroy
        redirect_to admin_odo_user_contexts_path(@odo_user), notice: "Context deleted."
      end

      def clone_context
        clone = @context.clone_for(@odo_user)
        redirect_to edit_admin_odo_user_context_path(@odo_user, clone), notice: "Context cloned. Edit your copy."
      end

      private

      def set_context
        @context = WritingContext.for_user(@odo_user).find(params[:id])
      end

      def context_params
        params.require(:writing_context).permit(
          :name, :slug, :description, :context_instructions, :position,
          context_profile: {}
        )
      end
    end
  end
end

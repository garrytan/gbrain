# frozen_string_literal: true

module Newsrooms
  class MembershipsController < Newsrooms::BaseController
    permit roles: [:admin]

    before_action :set_membership, only: [:edit, :update, :destroy]

    def index
      @memberships = @newsroom.newsroom_memberships
        .includes(:user)
        .order(role: :asc, created_at: :desc)
      @admin_count = @memberships.admin.count
    end

    def edit
    end

    def update
      if @membership.update(membership_params)
        redirect_to newsrooms_memberships_path(@newsroom), notice: "Role updated for #{@membership.user.display_name}"
      else
        render :edit, status: :unprocessable_entity
      end
    end

    def destroy
      user_name = @membership.user.display_name
      if @membership.destroy
        redirect_to newsrooms_memberships_path(@newsroom), notice: "#{user_name} removed from newsroom"
      else
        redirect_to newsrooms_memberships_path(@newsroom), alert: @membership.errors.full_messages.join(", ")
      end
    end

    private

    def set_membership
      @membership = @newsroom.newsroom_memberships.find(params[:id])
    end

    def membership_params
      params.require(:newsroom_membership).permit(:role)
    end
  end
end

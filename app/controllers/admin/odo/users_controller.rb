# frozen_string_literal: true

module Admin
  module Odo
    class UsersController < BaseController
      def show
        user = User.find(params[:id])
        redirect_to admin_odo_user_voices_path(user)
      end
    end
  end
end

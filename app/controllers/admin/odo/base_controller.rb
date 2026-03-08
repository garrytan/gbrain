# frozen_string_literal: true

module Admin
  module Odo
    class BaseController < Admin::BaseController
      layout "admin"

      private

      def set_odo_user
        @odo_user = User.find(params[:user_id])
      end
    end
  end
end

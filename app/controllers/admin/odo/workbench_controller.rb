# frozen_string_literal: true

module Admin
  module Odo
    class WorkbenchController < BaseController
      def index
        @admin_users = User.where(admin: true).includes(:writing_voices, :writing_contexts).order(:name)
      end
    end
  end
end

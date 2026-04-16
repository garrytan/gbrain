# frozen_string_literal: true

module Newsrooms
  class SourcesController < Newsrooms::BaseController
    permit roles: [:admin]

    # GET /newsrooms/:newsroom_slug/sources
    # Lands on the X tab (always available).
    def show
      redirect_to newsrooms_sources_x_index_path(@newsroom)
    end
  end
end

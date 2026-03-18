# frozen_string_literal: true

module Gatekeeper::Model
  extend ActiveSupport::Concern

  class_methods do
    def policy(klass)
      Gatekeeper.register(self, klass)
    end
  end
end

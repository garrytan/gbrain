# frozen_string_literal: true

class Gatekeeper::Registry
  def initialize
    @map = {}
  end

  def register(model, policy)
    @map[model] = policy
  end

  def policy_for(model_or_record)
    klass = case model_or_record
            when Class then model_or_record
            when ActiveRecord::Relation then model_or_record.klass
            else model_or_record.class
    end
    @map.fetch(klass) { raise Gatekeeper::NoPolicyError, "No policy registered for #{klass}" }
  end
end

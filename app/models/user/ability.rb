# frozen_string_literal: true

class User::Ability
  def initialize(user:, newsroom: Current.newsroom)
    @user = user
    @newsroom = newsroom
  end

  def read?(record)   = policy(record).read.authorized?
  def read(scope)     = scope.merge(policy(scope).read.scope)
  def write?(record)  = policy(record).write.authorized?
  def edit?(record)   = policy(record).manage.authorized?
  def manage?(record) = policy(record).manage.authorized?
  def admin?(record)  = policy(record).admin.authorized?

  def read!(record)   = guard!(policy(record).read)
  def write!(record)  = guard!(policy(record).write)
  def edit!(record)   = guard!(policy(record).manage)
  def manage!(record) = guard!(policy(record).manage)
  def admin!(record)  = guard!(policy(record).admin)

  private

  def policy(model_or_record)
    Gatekeeper.policy_for(model_or_record).new(user: @user, newsroom: @newsroom)
  end

  def guard!(action)
    raise Gatekeeper::NotAuthorizedError unless action.authorized?
    action
  end
end

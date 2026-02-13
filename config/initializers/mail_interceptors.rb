Rails.application.config.to_prepare do
  ActionMailer::Base.register_interceptor(BounceInterceptor)

  # RESEND_IN_DEV=1 → redirect all emails to garry@garryslist.org with debug subject
  if Rails.env.development? && ENV["RESEND_IN_DEV"] == "1"
    ActionMailer::Base.register_interceptor(DevRedirectInterceptor)
  end
end

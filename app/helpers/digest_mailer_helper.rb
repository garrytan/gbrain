# Backward compatibility — all methods now live in UserEmailHelper.
# DigestMailer and its views still reference this module name.
module DigestMailerHelper
  include UserEmailHelper
end

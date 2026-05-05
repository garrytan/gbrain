require "test_helper"

# Verifies the secret_key_base rotation logic from
# config/initializers/message_verifier_rotation.rb: when a previous
# secret_key_base is configured as a rotation, tokens signed under that
# previous key still verify after the application has rotated to a new key.
#
# We can't mutate Rails.application.message_verifiers in test (its config
# locks once verifiers have been built), so we build a fresh registry that
# mirrors how Rails::Application constructs its own factory:
#   ActiveSupport::MessageVerifiers.new do |salt, secret_key_base:|
#     key_generator(secret_key_base).generate_key(salt)
#   end
class MessageVerifierRotationTest < ActiveSupport::TestCase
  PURPOSE = "rotation_test_purpose".freeze

  test "verifier accepts tokens signed under previous_secret_key_base after rotation" do
    old_secret = "a" * 64
    new_secret = "b" * 64

    token = sign_with_secret_key_base(old_secret, PURPOSE, "payload-123")

    registry = build_registry(new_secret)
    registry.rotate(secret_key_base: old_secret)

    verified = registry[PURPOSE].verified(token)
    assert_equal "payload-123", verified
  end

  test "without rotation, token signed under unrelated secret does not verify" do
    new_secret    = "b" * 64
    other_secret  = "c" * 64

    token = sign_with_secret_key_base(other_secret, PURPOSE, "payload-456")

    registry = build_registry(new_secret)
    assert_nil registry[PURPOSE].verified(token)
  end

  private

  # Mirrors Rails::Application#message_verifiers factory.
  def build_registry(default_secret)
    ActiveSupport::MessageVerifiers.new do |salt, secret_key_base: default_secret|
      key_generator_for(secret_key_base).generate_key(salt)
    end.rotate_defaults
  end

  def key_generator_for(secret_key_base)
    ActiveSupport::CachingKeyGenerator.new(
      ActiveSupport::KeyGenerator.new(secret_key_base, iterations: 1000)
    )
  end

  def sign_with_secret_key_base(secret_key_base, salt, payload)
    key = key_generator_for(secret_key_base).generate_key(salt)
    ActiveSupport::MessageVerifier.new(key).generate(payload)
  end
end

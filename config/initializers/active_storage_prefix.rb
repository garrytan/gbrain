# Add prefix to ActiveStorage S3 keys for organization
# Files will be stored under "uploads/" instead of bucket root
Rails.application.config.after_initialize do
  ActiveStorage::Blob.class_eval do
    class << self
      alias_method :original_generate_unique_secure_token, :generate_unique_secure_token

      def generate_unique_secure_token(length: 28)
        "uploads/#{original_generate_unique_secure_token(length: length)}"
      end
    end
  end
end

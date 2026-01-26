# DEPRECATED (v0.12): Channel classification now happens during post generation
# via PostGenerationService and PostRegenerationService.
#
# This service is no longer used for new content. Kept for reference only.
# The LLM that generates posts also classifies them into channels, which is
# more accurate since it has full context of the content.
class ChannelClassificationService
  def initialize(verbose: true)
    @verbose = verbose
    Rails.logger.warn "[ChannelClassificationService] DEPRECATED - use PostGenerationService instead"
  end

  def classify_bundle(bundle)
    Rails.logger.warn "[ChannelClassificationService] DEPRECATED - classification happens during post generation"
    nil
  end

  def classify_all
    Rails.logger.warn "[ChannelClassificationService] DEPRECATED - classification happens during post generation"
    { keyword: 0, llm: 0, uncategorized: 0, skipped: 0, errors: 0 }
  end
end

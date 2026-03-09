# frozen_string_literal: true

require "test_helper"

class SynthesizeVoiceJobTest < ActiveSupport::TestCase
  test "calls VoiceExtractionService" do
    voice = writing_voices(:extracting_voice)

    service = mock
    service.expects(:extract!)
    VoiceExtractionService.stubs(:new).returns(service)

    SynthesizeVoiceJob.perform_now(voice.id)
  end

  test "resets voice to draft on ExtractionError" do
    voice = writing_voices(:extracting_voice)
    voice.update!(status: "extracting")

    service = mock
    service.expects(:extract!).raises(VoiceExtractionService::ExtractionError, "no sources")
    VoiceExtractionService.stubs(:new).returns(service)

    # retry_on catches the re-raised error, so just run and check status
    SynthesizeVoiceJob.perform_now(voice.id)

    voice.reload
    assert_equal "draft", voice.status
  end
end

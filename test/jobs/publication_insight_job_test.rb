require "test_helper"

class PublicationInsightJobTest < ActiveSupport::TestCase
  setup do
    @publication = publications(:growsf_pub)
    PublicationInsight.where(publication: @publication).delete_all
  end

  test "calls PublicationInsightService with the correct publication" do
    mock_service = mock("service")
    mock_service.expects(:generate!).once.returns(nil)
    PublicationInsightService.expects(:new).with(@publication).returns(mock_service)

    PublicationInsightJob.perform_now(@publication.id)
  end

  test "service returns nil does not crash" do
    PublicationInsightService.any_instance.stubs(:generate!).returns(nil)

    assert_nothing_raised do
      PublicationInsightJob.perform_now(@publication.id)
    end
  end

  test "service raises sets insight to failed" do
    # Pre-create a pending insight so the rescue can find it
    insight = PublicationInsight.create!(publication: @publication, status: "pending")

    PublicationInsightService.any_instance.stubs(:generate!).raises(RuntimeError.new("LLM timeout"))

    # Job should NOT raise — it rescues internally
    assert_nothing_raised do
      PublicationInsightJob.perform_now(@publication.id)
    end

    insight.reload
    assert_equal "failed", insight.status
    assert_equal "LLM timeout", insight.last_error
  end
end

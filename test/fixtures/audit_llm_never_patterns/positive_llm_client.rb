# Fixture: LlmClient form (should be detected)
class FakeTest
  def test_one
    LlmClient.any_instance.expects(:chat).never
  end
end

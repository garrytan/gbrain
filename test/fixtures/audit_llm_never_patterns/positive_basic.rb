# Fixture: basic single-line .never pattern (should be detected)
class FakeTest
  def test_one
    AnthropicAdapter.any_instance.expects(:chat).never
  end
end

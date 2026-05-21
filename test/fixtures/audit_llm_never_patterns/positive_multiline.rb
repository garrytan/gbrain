# Fixture: multiline chain with .with(...) (should be detected)
class FakeTest
  def test_one
    AnthropicAdapter.any_instance
      .expects(:chat)
      .with(has_entries(messages: []))
      .never
  end
end

# Fixture: .never on a different class — should NOT trigger
class FakeTest
  def test_one
    XApiService.any_instance.expects(:fetch_tweet).never
  end
end

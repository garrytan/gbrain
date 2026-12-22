**Facts saved in Hindi, Bengali, Tamil and seven other Indic scripts are found when you ask for them.**

### Fixed
- `recall` with a question and the saved facts of `search` read whole words in Hindi, Bengali, Punjabi, Gujarati, Odia, Tamil, Telugu, Kannada, Malayalam and Sinhala. Before, every word was cut at its vowel signs, so a fact asked back word for word was not found, and with embeddings on an unrelated one could be (#13236). Facts you already saved are found without rebuilding anything.
- A page section titled "C#" is no longer read as "C", so opening it works and saving a new "C" section leaves the C# notes alone (#13234).

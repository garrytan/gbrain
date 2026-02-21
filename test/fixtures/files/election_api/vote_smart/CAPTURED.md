# Vote Smart API Fixtures

## Capture Info
- **Date captured:** 2026-02-18 (hand-crafted from API docs, pending live verification)
- **API base:** `http://api.votesmart.org/`
- **Auth:** API key in query param (`?key={key}&o=JSON`)

## Files

### candidate_bio_15723.json
- **Endpoint:** `CandidateBio.getBio?candidateId=15723`
- **Candidate:** Gavin Newsom (well-known, stable test ID)
- **Notes:** Response wraps data in `bio.candidate` object

### candidate_ratings_15723.json
- **Endpoint:** `Rating.getCandidateRating?candidateId=15723`
- **Candidate:** Gavin Newsom
- **Notes:** Ratings wrapped in `candidateRating.rating` array. Each rating has nested `categories.category` array.

### candidates_by_office_ca_2024.json
- **Endpoint:** `Candidates.getByOfficeState?officeId=3&stateId=CA&year=2022`
- **Notes:** Response wraps list in `candidateList.candidate` array

### error_response.json
- **Hand-crafted** based on documented error format
- **Notes:** Vote Smart returns `{"error": {"errorMessage": "...", "statusCode": "..."}}` on errors

## Known Quirks
- All responses deeply nested (e.g., `bio.candidate.firstName` not `firstName`)
- `candidateId` is a string, not integer
- Ratings have nested `categories.category` which can be object or array depending on count
- Education/profession/political arrays may be empty arrays or absent entirely
- Photo URLs point to `static.votesmart.org`

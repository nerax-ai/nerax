import type { CandidateLoader, CandidateSource } from '../src/manager/candidate';

export function testCandidateSource(runtimeDomainId: string, loadCandidate: CandidateLoader): CandidateSource {
  return { runtimeDomainId, loadCandidate };
}

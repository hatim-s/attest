type CaseLine = {
  test_id: string;
  case_id: string;
  verdict: 'pass' | 'fail' | 'error';
  reason?: string;
};

/** Renders one case as an indented line that starts with its verdict and ends with its reason. */
const renderCaseLine = ({ test_id, case_id, verdict, reason }: CaseLine): string => {
  const line = `  ${verdict.toUpperCase().padEnd(5)}  ${test_id}/${case_id}`;

  return reason === undefined ? line : `${line}  ${reason}`;
};

export { renderCaseLine, type CaseLine };

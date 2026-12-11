import { useEthereumAccount } from '@hyperlane-xyz/widgets';
import { useQuery } from '@tanstack/react-query';
import { isAddress } from 'viem';
import { useReadContract } from 'wagmi';
import { useMultiProvider } from '../../chains/hooks';

// Chainalysis stopped updating its public on-chain sanctions oracle
// (0x40C57923924B5c5c5455c48D93317139ADDaC8fb) in March 2026. Set
// NEXT_PUBLIC_SANCTIONS_API_URL to opt in to an HTTPS sanctions API instead,
// or NEXT_PUBLIC_SANCTIONS_ORACLE_ADDRESS to point at another maintained contract.
const ORACLE_ABI = [
  {
    inputs: [
      {
        internalType: 'address',
        name: 'addr',
        type: 'address',
      },
    ],
    name: 'isSanctioned',
    outputs: [
      {
        internalType: 'bool',
        name: '',
        type: 'bool',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
] as const;
const DEFAULT_ORACLE_ADDRESS = '0x40C57923924B5c5c5455c48D93317139ADDaC8fb' as const;
const SANCTIONS_API_TIMEOUT_MS = 5_000;

const customOracle = (process.env.NEXT_PUBLIC_SANCTIONS_ORACLE_ADDRESS || '').trim();
const hasInvalidOracleOverride = Boolean(customOracle) && !isAddress(customOracle);
if (hasInvalidOracleOverride) {
  console.error(
    'Invalid NEXT_PUBLIC_SANCTIONS_ORACLE_ADDRESS; failing closed instead of querying the default oracle.',
  );
}
const ORACLE_ADDRESS: `0x${string}` = isAddress(customOracle)
  ? customOracle
  : DEFAULT_ORACLE_ADDRESS;
const SANCTIONS_API_URL = (process.env.NEXT_PUBLIC_SANCTIONS_API_URL || '').trim();

export async function fetchSanctionsApiStatus(
  address: string,
  apiUrl: string,
  signal?: AbortSignal,
): Promise<boolean> {
  let base: URL;
  try {
    base = new URL(apiUrl.trim());
  } catch {
    throw new Error('Invalid NEXT_PUBLIC_SANCTIONS_API_URL');
  }
  if (base.protocol !== 'https:' || base.username || base.password) {
    throw new Error('NEXT_PUBLIC_SANCTIONS_API_URL must use https without embedded credentials');
  }
  const basePath = base.pathname.replace(/\/+$/, '');
  const endpoint = new URL(base.origin);
  endpoint.pathname = `${basePath}/v1/check/${encodeURIComponent(address)}`;
  endpoint.searchParams.set('only', 'sanctions');

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), SANCTIONS_API_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint.toString(), {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Sanctions API HTTP ${res.status}`);
    const data = (await res.json()) as {
      sanctions?: { complete?: unknown; status?: unknown };
    };
    if (data?.sanctions?.complete !== true) {
      throw new Error('Sanctions API returned incomplete coverage');
    }
    const status = data.sanctions.status;
    if (status === 'SANCTIONED') return true;
    if (status === 'NONE' || status === 'UNSANCTIONED') return false;
    throw new Error('Sanctions API returned unrecognized status');
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export function useIsAccountChainalysisSanctioned() {
  const multiProvider = useMultiProvider();
  const evmAddress = useEthereumAccount(multiProvider).addresses[0]?.address;
  const useApi = Boolean(SANCTIONS_API_URL);

  const apiSanctioned = useQuery({
    queryKey: ['sanctions-api', SANCTIONS_API_URL, evmAddress],
    queryFn: ({ signal }) => fetchSanctionsApiStatus(evmAddress!, SANCTIONS_API_URL, signal),
    enabled: useApi && Boolean(evmAddress),
    staleTime: 5 * 60 * 1000,
    refetchInterval: 5 * 60 * 1000,
  });

  const sanctioned = useReadContract({
    abi: ORACLE_ABI,
    functionName: 'isSanctioned',
    args: [isAddress(evmAddress) ? evmAddress : '0x'],
    chainId: 1,
    address: ORACLE_ADDRESS,
    query: { enabled: !useApi && !hasInvalidOracleOverride && !!evmAddress },
  });

  if (!evmAddress) return false;
  if (useApi) {
    // Fail closed while pending or on API/coverage errors in opt-in API mode.
    return apiSanctioned.data !== false;
  }
  if (hasInvalidOracleOverride) return true;
  return Boolean(sanctioned.data);
}

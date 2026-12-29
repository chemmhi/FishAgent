import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountProxyApi } from './proxy-api';
import type {
  AccountProxySaveInput,
  AccountProxySettingsState,
  AccountProxyTestInput,
  AccountProxyTestResultVM,
  TailscaleConnectInput,
  TailscaleDerpServerProbeResultVM,
  TailscaleDerpServerStatusVM,
  TailscaleDerpVerifierStatusVM,
  TailscaleGatewayStatusVM,
} from './types';

export interface AccountProxyTestState {
  phase: 'idle' | 'testing' | 'done' | 'error';
  result: AccountProxyTestResultVM | null;
  error: string | null;
}

export interface TailscaleControlState {
  phase: 'idle' | 'loading' | 'connecting' | 'ready' | 'error';
  status: TailscaleGatewayStatusVM | null;
  error: string | null;
}

export interface TailscaleDerpVerifierState {
  phase: 'idle' | 'loading' | 'connecting' | 'ready' | 'error';
  status: TailscaleDerpVerifierStatusVM | null;
  error: string | null;
}

export interface TailscaleDerpServerState {
  phase: 'idle' | 'loading' | 'submitting' | 'ready' | 'error';
  status: TailscaleDerpServerStatusVM | null;
  probing: boolean;
  probeResult: TailscaleDerpServerProbeResultVM | null;
  error: string | null;
}

export interface AccountProxySettingsController {
  state: AccountProxySettingsState;
  testState: AccountProxyTestState;
  tailscaleState: TailscaleControlState;
  derpVerifierState: TailscaleDerpVerifierState;
  derpServerState?: TailscaleDerpServerState;
  reload(): Promise<void>;
  save(input: Omit<AccountProxySaveInput, 'accountId'>): Promise<void>;
  test(input?: Omit<AccountProxyTestInput, 'accountId'>): Promise<AccountProxyTestResultVM | null>;
  clearTest(): void;
  refreshTailscaleStatus(): Promise<TailscaleGatewayStatusVM | null>;
  connectTailscale(input?: Omit<TailscaleConnectInput, 'accountId'>): Promise<TailscaleGatewayStatusVM | null>;
  disconnectTailscale(purgeState?: boolean): Promise<void>;
  refreshDerpVerifierStatus(): Promise<TailscaleDerpVerifierStatusVM | null>;
  connectDerpVerifier(authKey?: string): Promise<TailscaleDerpVerifierStatusVM | null>;
  disconnectDerpVerifier(purgeState?: boolean): Promise<void>;
  refreshDerpServerStatus?(): Promise<TailscaleDerpServerStatusVM | null>;
  startDerpServer?(publicIp: string): Promise<TailscaleDerpServerStatusVM | null>;
  stopDerpServer?(): Promise<TailscaleDerpServerStatusVM | null>;
  probeDerpServer?(): Promise<TailscaleDerpServerProbeResultVM | null>;
}

export function useAccountProxySettingsController(
  api: AccountProxyApi,
  accountId?: string,
): AccountProxySettingsController {
  const [state, setState] = useState<AccountProxySettingsState>({
    phase: accountId ? 'loading' : 'idle',
    data: null,
    error: null,
  });
  const [testState, setTestState] = useState<AccountProxyTestState>({
    phase: 'idle',
    result: null,
    error: null,
  });
  const [tailscaleState, setTailscaleState] = useState<TailscaleControlState>({
    phase: 'idle',
    status: null,
    error: null,
  });
  const [derpVerifierState, setDerpVerifierState] = useState<TailscaleDerpVerifierState>({
    phase: 'idle',
    status: null,
    error: null,
  });
  const [derpServerState, setDerpServerState] = useState<TailscaleDerpServerState>({
    phase: 'idle',
    status: null,
    probing: false,
    probeResult: null,
    error: null,
  });
  const requestSeqRef = useRef(0);

  const reload = useCallback(async () => {
    if (!accountId) {
      setState({ phase: 'idle', data: null, error: null });
      setTestState({ phase: 'idle', result: null, error: null });
      setTailscaleState({ phase: 'idle', status: null, error: null });
      return;
    }
    const seq = ++requestSeqRef.current;
    setState((prev) => ({
      phase: 'loading',
      data: prev.data?.accountId === accountId ? prev.data : null,
      error: null,
    }));
    try {
      const data = await api.get(accountId);
      if (seq !== requestSeqRef.current) return;
      setState({ phase: 'success', data, error: null });
    } catch (error) {
      if (seq !== requestSeqRef.current) return;
      setState((prev) => ({
        phase: 'error',
        data: prev.data?.accountId === accountId ? prev.data : null,
        error: error instanceof Error ? error.message : '读取账号代理配置失败，请重试。',
      }));
    }
  }, [api, accountId]);

  useEffect(() => {
    setTestState({ phase: 'idle', result: null, error: null });
    setTailscaleState({ phase: 'idle', status: null, error: null });
    void reload();
  }, [reload]);

  const save = useCallback(async (input: Omit<AccountProxySaveInput, 'accountId'>) => {
    if (!accountId) return;
    const seq = ++requestSeqRef.current;
    setState((prev) => ({ ...prev, phase: 'submitting', error: null }));
    try {
      const saved = await api.save({ ...input, accountId });
      if (seq !== requestSeqRef.current) return;
      setState({ phase: 'saved', data: saved, error: null, lastAction: 'saved' });
    } catch (error) {
      if (seq !== requestSeqRef.current) return;
      setState((prev) => ({
        ...prev,
        phase: 'error',
        error: error instanceof Error ? error.message : '保存代理配置失败，请检查配置后重试。',
      }));
      throw error;
    }
  }, [api, accountId]);

  const test = useCallback(async (input?: Omit<AccountProxyTestInput, 'accountId'>) => {
    if (!accountId) return null;
    setTestState({ phase: 'testing', result: null, error: null });
    try {
      const result = await api.test({ ...(input ?? {}), accountId });
      setTestState({ phase: 'done', result, error: null });
      try {
        const latest = await api.get(accountId);
        setState((prev) => prev.data?.accountId === accountId ? { ...prev, data: latest } : prev);
      } catch {
        // Keep test result visible even if background refresh fails.
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : '代理连通性测试失败，请检查主机、端口和 Tailscale 网络。';
      setTestState({ phase: 'error', result: null, error: message });
      return null;
    }
  }, [api, accountId]);

  const clearTest = useCallback(() => {
    setTestState({ phase: 'idle', result: null, error: null });
  }, []);

  const refreshTailscaleStatus = useCallback(async () => {
    if (!accountId || !api.getTailscaleStatus) return null;
    setTailscaleState((prev) => ({ ...prev, phase: prev.status ? prev.phase : 'loading', error: null }));
    try {
      const status = await api.getTailscaleStatus(accountId);
      setTailscaleState({ phase: 'ready', status, error: status.errorMessage ?? null });
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : '查询 Tailscale 托管节点状态失败';
      setTailscaleState((prev) => ({ phase: 'error', status: prev.status, error: message }));
      return null;
    }
  }, [api, accountId]);

  const connectTailscale = useCallback(async (input?: Omit<TailscaleConnectInput, 'accountId'>) => {
    if (!accountId || !api.connectTailscale) return null;
    setTailscaleState((prev) => ({ ...prev, phase: 'connecting', error: null }));
    try {
      const status = await api.connectTailscale({ ...(input ?? {}), accountId });
      setTailscaleState({ phase: 'ready', status, error: status.errorMessage ?? null });
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : '连接 Tailscale 失败，请检查 Auth Key 或托管网关状态';
      setTailscaleState((prev) => ({ phase: 'error', status: prev.status, error: message }));
      return null;
    }
  }, [api, accountId]);

  const disconnectTailscale = useCallback(async (purgeState = false) => {
    if (!accountId || !api.disconnectTailscale) return;
    setTailscaleState((prev) => ({ ...prev, phase: 'connecting', error: null }));
    try {
      await api.disconnectTailscale(accountId, purgeState);
      if (api.getTailscaleStatus) {
        const status = await api.getTailscaleStatus(accountId);
        setTailscaleState({ phase: 'ready', status, error: null });
      } else {
        setTailscaleState({ phase: 'idle', status: null, error: null });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '断开 Tailscale 托管节点失败';
      setTailscaleState((prev) => ({ phase: 'error', status: prev.status, error: message }));
    }
  }, [api, accountId]);

  const refreshDerpVerifierStatus = useCallback(async () => {
    if (!api.getDerpVerifierStatus) return null;
    setDerpVerifierState((prev) => ({ ...prev, phase: prev.status ? prev.phase : 'loading', error: null }));
    try {
      const status = await api.getDerpVerifierStatus();
      setDerpVerifierState({ phase: 'ready', status, error: status.errorMessage ?? null });
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : '查询 DERP 校验节点状态失败';
      setDerpVerifierState((prev) => ({ phase: 'error', status: prev.status, error: message }));
      return null;
    }
  }, [api]);

  const connectDerpVerifier = useCallback(async (authKey?: string) => {
    if (!api.connectDerpVerifier) return null;
    setDerpVerifierState((prev) => ({ ...prev, phase: 'connecting', error: null }));
    try {
      const status = await api.connectDerpVerifier(authKey);
      setDerpVerifierState({ phase: 'ready', status, error: status.errorMessage ?? null });
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : '授权 DERP 校验节点失败，请检查 Auth Key 或托管网关状态';
      setDerpVerifierState((prev) => ({ phase: 'error', status: prev.status, error: message }));
      return null;
    }
  }, [api]);

  const disconnectDerpVerifier = useCallback(async (purgeState = false) => {
    if (!api.disconnectDerpVerifier) return;
    setDerpVerifierState((prev) => ({ ...prev, phase: 'connecting', error: null }));
    try {
      await api.disconnectDerpVerifier(purgeState);
      if (api.getDerpVerifierStatus) {
        const status = await api.getDerpVerifierStatus();
        setDerpVerifierState({ phase: 'ready', status, error: null });
      } else {
        setDerpVerifierState({ phase: 'idle', status: null, error: null });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '断开 DERP 校验节点失败';
      setDerpVerifierState((prev) => ({ phase: 'error', status: prev.status, error: message }));
    }
  }, [api]);

  const refreshDerpServerStatus = useCallback(async () => {
    if (!api.getDerpServerStatus) return null;
    setDerpServerState((prev) => ({ ...prev, phase: prev.status ? prev.phase : 'loading', error: null }));
    try {
      const status = await api.getDerpServerStatus();
      setDerpServerState((prev) => ({
        ...prev,
        phase: 'ready',
        status,
        error: status.errorMessage ?? status.lastError ?? null,
      }));
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : '查询内置 DERP 中继状态失败';
      setDerpServerState((prev) => ({ ...prev, phase: 'error', error: message }));
      return null;
    }
  }, [api]);

  const startDerpServer = useCallback(async (publicIp: string) => {
    if (!api.startDerpServer) return null;
    setDerpServerState((prev) => ({ ...prev, phase: 'submitting', probeResult: null, error: null }));
    try {
      const status = await api.startDerpServer(publicIp);
      setDerpServerState((prev) => ({
        ...prev,
        phase: 'ready',
        status,
        error: status.errorMessage ?? status.lastError ?? null,
      }));
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : '启动内置 DERP 中继失败，请检查公网 IP 后重试';
      setDerpServerState((prev) => ({ ...prev, phase: 'error', error: message }));
      return null;
    }
  }, [api]);

  const stopDerpServer = useCallback(async () => {
    if (!api.stopDerpServer) return null;
    setDerpServerState((prev) => ({ ...prev, phase: 'submitting', probeResult: null, error: null }));
    try {
      const status = await api.stopDerpServer();
      setDerpServerState((prev) => ({
        ...prev,
        phase: 'ready',
        status,
        probeResult: null,
        error: status.errorMessage ?? null,
      }));
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : '停止内置 DERP 中继失败';
      setDerpServerState((prev) => ({ ...prev, phase: 'error', error: message }));
      return null;
    }
  }, [api]);

  const probeDerpServer = useCallback(async () => {
    if (!api.probeDerpServer) return null;
    setDerpServerState((prev) => ({ ...prev, probing: true, error: null }));
    try {
      const probeResult = await api.probeDerpServer();
      setDerpServerState((prev) => ({ ...prev, probing: false, probeResult }));
      return probeResult;
    } catch (error) {
      const message = error instanceof Error ? error.message : '检测公网端口失败';
      setDerpServerState((prev) => ({ ...prev, probing: false, error: message }));
      return null;
    }
  }, [api]);

  return {
    state,
    testState,
    tailscaleState,
    derpVerifierState,
    derpServerState,
    reload,
    save,
    test,
    clearTest,
    refreshTailscaleStatus,
    connectTailscale,
    disconnectTailscale,
    refreshDerpVerifierStatus,
    connectDerpVerifier,
    disconnectDerpVerifier,
    refreshDerpServerStatus,
    startDerpServer,
    stopDerpServer,
    probeDerpServer,
  };
}

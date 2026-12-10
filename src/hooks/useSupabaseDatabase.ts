/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef } from 'react';
import { supabase } from '../supabaseClient';
import { 
  Usuario, Categoria, Material, Cautela, CautelaItem, 
  AuditoriaLog, OcorrenciaRelatorio, SituacaoMilitar, 
  StatusMaterial, CondicaoUso, ArmaParticular, PendenciaServico,
  Quartel
} from '../types';
import { hashSHA256 } from '../utils/crypto';
import { 
  mockUsuarios, mockCategorias, mockMateriais, 
  mockCautelas, mockCautelaItens, mockAuditoriaLogs, 
  mockOcorrencias 
} from '../mockData';
import { useOfflineDatabase } from './useOfflineDatabase';

const defaultModelosArmas = [
  { modelo: 'Pistola CZ - P10', calibre: '9mm' },
  { modelo: 'Fuzil Imbel IA2 5.56', calibre: '5.56mm' },
  { modelo: 'Espingarda Calibre 12', calibre: '12' }
];

let _idCounterSupabase = 0;
const gerarIdUnico = (prefix: string = 'ITEM'): string => {
  _idCounterSupabase = (_idCounterSupabase + 1) % 1000000;
  const timestamp = Date.now().toString(36).toUpperCase();
  const counterHex = _idCounterSupabase.toString(36).toUpperCase().padStart(4, '0');
  const rand = Math.floor(100000 + Math.random() * 900000);
  return `${prefix}-${timestamp}-${counterHex}-${rand}`;
};

/**
 * Utilitário de busca paginada completa com suporte a ordenação determinística por chave primária
 * para contornar o limite rígido de 1.000 registros por requisição do PostgREST/Supabase.
 */
async function fetchAllPaginated<T = any>(
  queryBuilderFn: (from: number, to: number) => PromiseLike<{ data: any; error: any }>
): Promise<T[]> {
  const PAGE_SIZE = 1000;
  let allData: T[] = [];
  let from = 0;
  let hasMore = true;

  while (hasMore) {
    const to = from + PAGE_SIZE - 1;
    const { data, error } = await queryBuilderFn(from, to);
    if (error) {
      console.error(`SGBD Paginação: Erro ao buscar registros [${from}..${to}]:`, error);
      throw error;
    }
    if (data && data.length > 0) {
      allData = allData.concat(data);
      if (data.length < PAGE_SIZE) {
        hasMore = false;
      } else {
        from += PAGE_SIZE;
      }
    } else {
      hasMore = false;
    }
  }

  return allData;
}

// Distingue "a internet caiu" de "o banco recusou". Erro com código (Postgres/PostgREST,
// ex.: 23505, P0001, PGRST301) é SEMPRE recusa do banco. Sem código e com cara de falha de
// conexão é rede. Na dúvida, devolve false (trata como recusa e conta tentativa).
export function ehErroDeRede(err: any): boolean {
  if (!err) return false;
  if (String(err.code ?? '').trim() !== '') return false;

  const status = Number(err.status ?? err.statusCode ?? NaN);
  if (status === 0 || status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 524)) {
    return true;
  }

  const nome = String(err.name ?? '');
  const msg = String(err.message ?? err);
  if (/failed to fetch|fetch failed|networkerror|network request failed|net::err_|load failed|timed out|timeout/i.test(msg)) {
    return true;
  }
  return (nome === 'TypeError' || nome === 'AbortError') && !err.details;
}

export function useSupabaseDatabase(activeArmeiroMatricula?: string, quartelId?: string | null, enabled: boolean = true) {
  const offlineDb = useOfflineDatabase();
  const [isOnline, setIsOnline] = useState(typeof window !== 'undefined' ? window.navigator.onLine : true);
  const isFetchingRef = useRef(false);
  const isSyncingRef = useRef(false);
  const wasDisconnectedRef = useRef(false);

  const gerarProximoIdCautela = async (): Promise<string> => {
    if (isOnline) {
      for (let tentativa = 1; tentativa <= 3; tentativa++) {
        try {
          const { data, error } = await supabase.rpc('proximo_id_cautela');
          if (!error && data && typeof data === 'string' && data.startsWith('CAUT-')) {
            return data;
          }
          console.warn(`Tentativa ${tentativa} de obter proximo_id_cautela via RPC falhou:`, error?.message);
        } catch (e: any) {
          console.warn(`Exceção na tentativa ${tentativa} de obter proximo_id_cautela:`, e?.message);
        }
      }
    }
    // Fallback de alta entropia com timestamp + aleatório caso offline ou falha de RPC
    const agora = new Date();
    const ano = agora.getFullYear();
    const timestamp = Date.now().toString(36).toUpperCase();
    const rand = Math.floor(1000 + Math.random() * 9000);
    return `CAUT-${timestamp}-${rand}-${ano}`;
  };

  const [usuarios, setUsuarios] = useState<Usuario[]>([]);
  const [materiais, setMateriais] = useState<Material[]>([]);
  const [categorias, setCategorias] = useState<Categoria[]>([]);
  const [cautelas, setCautelas] = useState<Cautela[]>([]);
  const [cautelaItens, setCautelaItens] = useState<CautelaItem[]>([]);
  const [auditoriaLogs, setAuditoriaLogs] = useState<AuditoriaLog[]>([]);
  // Os logs são a maior tabela: são baixados à parte, depois que a tela já abriu
  const [logsStatus, setLogsStatus] = useState<'carregando' | 'pronto' | 'erro' | 'sem_internet'>('carregando');
  const logsSessaoRef = useRef(0); // muda a cada logout, para descartar carga de sessão antiga
  const logsEmAndamentoRef = useRef<Promise<boolean> | null>(null); // trava
  const ultimaCargaLogsRef = useRef<Promise<boolean> | null>(null); // para o botão "Atualizar dados" esperar
  const logsRodarDeNovoRef = useRef(false);
  const logsCompletosRef = useRef(false); // o histórico já chegou inteiro nesta sessão
  const logsDaSessaoRef = useRef(new Set<string>()); // criados aqui e ainda não vistos no servidor
  const [ocorrencias, setOcorrencias] = useState<OcorrenciaRelatorio[]>([]);
  const [modelosArmas, setModelosArmas] = useState<Array<{ modelo: string; calibre: string }>>([]);
  const [armasParticulares, setArmasParticulares] = useState<ArmaParticular[]>([]);
  const [pendenciasServico, setPendenciasServico] = useState<PendenciaServico[]>([]);
  const [quarteis, setQuarteis] = useState<Quartel[]>([]);

  const [filaSincronizacao, setFilaSincronizacao] = useState<any[]>([]);
  const [syncQueueErrors, setSyncQueueErrors] = useState<Record<number, string>>({});

  const carregarFilaSincronizacao = async () => {
    if (!offlineDb.isDbReady) return;
    try {
      const fila = await offlineDb.obterFilaSincronizacao();
      setFilaSincronizacao(fila);
    } catch (err) {
      console.error('Erro ao carregar fila de sincronização:', err);
    }
  };

  const enfileirarEAtualizar = async (operacao: string, payload: any) => {
    await offlineDb.enfileirarTransacaoOffline(operacao, payload);
    await carregarFilaSincronizacao();
  };

  const removerItemFilaSincronizacao = async (id: number) => {
    await offlineDb.removerTransacaoFila(id);
    setSyncQueueErrors(prev => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    await carregarFilaSincronizacao();
  };

  // "Tentar de novo" num item travado: zera as tentativas dele e roda o ciclo da fila
  const retentarItemFilaSincronizacao = async (id: number) => {
    await offlineDb.reiniciarTentativasFila(id);
    setSyncQueueErrors(prev => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    await carregarFilaSincronizacao();
    await processarFilaRef.current();
  };

  const limparFilaSincronizacao = async () => {
    await offlineDb.limparFilaSincronizacao();
    setSyncQueueErrors({});
    await carregarFilaSincronizacao();
  };

  useEffect(() => {
    if (offlineDb.isDbReady) {
      carregarFilaSincronizacao();
    }
  }, [offlineDb.isDbReady]);

  const [isLoading, setIsLoading] = useState(enabled);
  const [dbError, setDbError] = useState<string | null>(null);

  // Auditoria 2026 (passo C1): os dados só são carregados DEPOIS do login.
  // "enabled" = dispositivo autorizado E usuário logado (definido no App.tsx).
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const [dadosCarregados, setDadosCarregados] = useState(false);

  // Ao sair (logout) ou antes do login: limpa da memória tudo o que foi carregado
  useEffect(() => {
    if (enabled) return;
    setUsuarios([]);
    setMateriais([]);
    setCategorias([]);
    setCautelas([]);
    setCautelaItens([]);
    setAuditoriaLogs([]);
    logsSessaoRef.current++;
    logsEmAndamentoRef.current = null;
    ultimaCargaLogsRef.current = null;
    logsRodarDeNovoRef.current = false;
    logsCompletosRef.current = false;
    logsDaSessaoRef.current.clear();
    setLogsStatus('carregando');
    setOcorrencias([]);
    setModelosArmas([]);
    setArmasParticulares([]);
    setPendenciasServico([]);
    setQuarteis([]);
    setDbError(null);
    setIsLoading(false);
    setDadosCarregados(false);
  }, [enabled]);

  // Monitorar status de internet
  useEffect(() => {
    const handleOnline = () => {
      console.log('SGBD Conexão: Internet restabelecida.');
      setIsOnline(true);
    };
    const handleOffline = () => {
      console.log('SGBD Conexão: Internet desconectada. Modo contingência ativo.');
      setIsOnline(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // ---- CARGA DOS LOGS DE AUDITORIA (em segundo plano) ----
  // A lista do servidor vale; da memória só ficam os logs criados aqui que ele ainda não devolveu.
  // Assim, log apagado no banco também some da tela e da impressão.
  const carregarLogs = (): Promise<boolean> => {
    if (logsEmAndamentoRef.current) {
      logsRodarDeNovoRef.current = true;
      return logsEmAndamentoRef.current;
    }
    const sessao = logsSessaoRef.current;

    const executar = async (): Promise<boolean> => {
      let ok = false;
      do {
        logsRodarDeNovoRef.current = false;
        setLogsStatus(prev => (prev === 'pronto' ? 'pronto' : 'carregando'));
        try {
          const logs = await fetchAllPaginated<AuditoriaLog>((from, to) =>
            supabase
              .from('auditoria_logs')
              .select('*')
              .order('data_hora', { ascending: false })
              .order('id_log', { ascending: true })
              .range(from, to)
          );
          if (sessao !== logsSessaoRef.current || !enabledRef.current) break;

          const doServidor = logs || [];
          const idsServidor = new Set(doServidor.map(l => l.id_log));
          const daSessao = logsDaSessaoRef.current;
          idsServidor.forEach(id => daSessao.delete(id));
          setAuditoriaLogs(prev => {
            const soAqui = prev.filter(l => daSessao.has(l.id_log) && !idsServidor.has(l.id_log));
            if (soAqui.length === 0) return doServidor;
            return [...soAqui, ...doServidor].sort(
              (a, b) => new Date(b.data_hora).getTime() - new Date(a.data_hora).getTime()
            );
          });
          setLogsStatus('pronto');
          logsCompletosRef.current = true;
          ok = true;
        } catch (error) {
          if (sessao !== logsSessaoRef.current) break;
          console.error('Erro ao buscar os logs de auditoria:', error);
          setLogsStatus(navigator.onLine ? 'erro' : 'sem_internet');
          logsCompletosRef.current = false;
          ok = false;
        }
      } while (logsRodarDeNovoRef.current && sessao === logsSessaoRef.current);

      if (sessao === logsSessaoRef.current) logsEmAndamentoRef.current = null;
      return ok;
    };

    const carga = executar();
    logsEmAndamentoRef.current = carga;
    ultimaCargaLogsRef.current = carga;
    return carga;
  };

  // Matrículas com PIN criado sem internet e ainda não enviado
  const matriculasComPinNaFila = async (): Promise<Set<string>> => {
    const matriculas = new Set<string>();
    for (const item of await offlineDb.obterFilaSincronizacao()) {
      if (item.operacao !== 'CADASTRAR_SENHA' && item.operacao !== 'CADASTRAR_POLICIAL') continue;
      const p = JSON.parse(item.payload);
      const matricula = p.matricula || p.userToInsert?.matricula;
      if (matricula) matriculas.add(matricula);
    }
    return matriculas;
  };

  // ---- BUSCAR DADOS DO SUPABASE AO INICIAR ----
  // semHistorico = não baixa logs de auditoria nem ocorrências (carga automática, para gastar menos dados)
  const fetchData = async (
    isSilent: boolean = false,
    semHistorico: boolean = false,
    // semLogs: volta da internet e envio da fila não baixam de novo o histórico que já está completo
    semLogs: boolean = false
  ): Promise<{ status: 'ok' | 'erro' | 'ocupado'; erro?: string }> => {
    if (isFetchingRef.current) {
      console.log('SGBD: fetchData ignorado pois outra busca já está em andamento (mutex).');
      return { status: 'ocupado' };
    }
    isFetchingRef.current = true;
    try {
      if (!isSilent) {
        setIsLoading(true);
        setDbError(null);
      }

      if (!isOnline) {
        console.log('SGBD Offline: Dispositivo offline. Carregando dados do SQLite local...');
        const [localUsers, localMaterials, localCautelas, localItems] = await Promise.all([
          offlineDb.obterUsuariosLocal(),
          offlineDb.obterMateriaisLocal(),
          offlineDb.obterCautelasLocal(),
          offlineDb.obterCautelaItensLocal()
        ]);

        // Saiu do sistema enquanto carregava: não mostra nada
        if (!enabledRef.current) return { status: 'ok' };
        
        const mappedUsers = localUsers.map(u => ({ ...u, senha_hash: '' } as Usuario));
        setUsuarios(mappedUsers);
        setMateriais(localMaterials);
        setCautelas(localCautelas);
        setCautelaItens(localItems);
        setLogsStatus(prev => (prev === 'pronto' ? 'pronto' : 'sem_internet'));
        if (!isSilent) setIsLoading(false);
        return { status: 'ok' };
      }

      console.log('SGBD: Iniciando busca de dados paralela paginada (fetchData)...');

      // Lida antes de baixar: a fila pode ser enviada enquanto a carga ainda roda
      const pinNaFilaAntes = await matriculasComPinNaFila();

      const [
        users,
        materials,
        categories,
        cautelasData,
        items,
        ocos,
        models,
        privateWeapons,
        dbPendencias,
        quarteisData,
        { count: countCautelasReal },
        { count: countItensReal },
        { count: countMateriaisReal }
      ] = await Promise.all([
        fetchAllPaginated<any>((from, to) =>
          supabase
            .from('usuarios')
            .select('matricula, nome, nome_de_guerra, perfil, posto_graduacao, situacao_cautela, data_ultimo_teste_psicologico, motivo_suspensao, id_quartel, tentativas_login, bloqueado_ate, senha_hash, auth_user_id, assinatura_foto, nome_usuario')
            .is('deletado_em', null)
            .order('matricula', { ascending: true })
            .range(from, to)
        ),
        fetchAllPaginated<Material>((from, to) =>
          supabase
            .from('materiais')
            .select('*')
            .is('deletado_em', null)
            .order('id_material', { ascending: true })
            .range(from, to)
        ),
        fetchAllPaginated<Categoria>((from, to) =>
          supabase
            .from('categorias')
            .select('*')
            .order('id_categoria', { ascending: true })
            .range(from, to)
        ),
        fetchAllPaginated<Cautela>((from, to) =>
          supabase
            .from('cautelas')
            .select('*')
            .is('deletado_em', null)
            .order('id_cautela', { ascending: true })
            .range(from, to)
        ),
        fetchAllPaginated<CautelaItem>((from, to) =>
          supabase
            .from('cautela_itens')
            .select('*')
            .is('deletado_em', null)
            .order('id_cautela_item', { ascending: true })
            .range(from, to)
        ),
        semHistorico ? Promise.resolve(null) : fetchAllPaginated<OcorrenciaRelatorio>((from, to) =>
          supabase
            .from('ocorrencias')
            .select('*')
            .is('deletado_em', null)
            .order('data_hora', { ascending: false })
            .order('id_ocorrencia', { ascending: true })
            .range(from, to)
        ),
        fetchAllPaginated<any>((from, to) =>
          supabase
            .from('modelos_armas')
            .select('*')
            .order('modelo', { ascending: true })
            .range(from, to)
        ),
        fetchAllPaginated<ArmaParticular>((from, to) =>
          supabase
            .from('armas_particulares')
            .select('*')
            .is('deletado_em', null)
            .order('data_deposito', { ascending: false })
            .order('id_particular', { ascending: true })
            .range(from, to)
        ),
        fetchAllPaginated<PendenciaServico>((from, to) =>
          supabase
            .from('pendencias_servico')
            .select('*')
            .is('deletado_em', null)
            .order('data_criacao', { ascending: false })
            .order('id_pendencia', { ascending: true })
            .range(from, to)
        ),
        fetchAllPaginated<Quartel>((from, to) =>
          supabase
            .from('quarteis')
            .select('*')
            .is('deletado_em', null)
            .eq('ativo', true)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        supabase.from('cautelas').select('*', { count: 'exact', head: true }).is('deletado_em', null),
        supabase.from('cautela_itens').select('*', { count: 'exact', head: true }).is('deletado_em', null),
        supabase.from('materiais').select('*', { count: 'exact', head: true }).is('deletado_em', null)
      ]);

      console.log('SGBD: Todas as queries paralelas paginadas finalizadas com sucesso.');

      // Saiu do sistema enquanto carregava: não mostra nem grava nada
      if (!enabledRef.current) return { status: 'ok' };

      let mappedUsers = (users || []).map(u => ({ ...u, senha_hash: '' } as Usuario));
      if (activeArmeiroMatricula && activeArmeiroMatricula.trim().toUpperCase() === 'ADMIN') {
        const hasAdmin = mappedUsers.some(u => u.matricula.trim().toUpperCase() === 'ADMIN');
        if (!hasAdmin) {
          mappedUsers.push({
            matricula: 'ADMIN',
            nome: 'Administrador do Sistema',
            nome_de_guerra: 'Admin',
            senha_hash: '',
            perfil: 'admin',
            posto_graduacao: 'Administrador',
            situacao_cautela: 'apto',
            data_ultimo_teste_psicologico: '2099-12-31',
            id_quartel: null
          });
        }
      }

      // Trava de integridade defensiva: Só executa auto-reconciliação se os dados baixados corresponderem ao count real do banco
      const rawCautelas = cautelasData || [];
      const rawItens = items || [];
      const rawMaterials = materials || [];

      const dadosIntegramenteCarregados = 
        countCautelasReal !== null && countCautelasReal !== undefined && rawCautelas.length === countCautelasReal &&
        countItensReal !== null && countItensReal !== undefined && rawItens.length === countItensReal &&
        countMateriaisReal !== null && countMateriaisReal !== undefined && rawMaterials.length === countMateriaisReal;

      let usuariosParaExibir = mappedUsers;
      let materiaisParaExibir = rawMaterials;

      if (dadosIntegramenteCarregados) {
        // Auto-reconciliação bidirecional de militares
        const activeCautelasSet = new Set(
          rawCautelas
            .filter(c => {
              const st = c.status_cautela?.toLowerCase().trim();
              return st === 'ativa' || st === 'atrasada' || st === 'prorrogada';
            })
            .map(c => c.matricula_policial)
        );

        const usuariosParaRehabilitar: string[] = [];
        const usuariosParaPender: string[] = [];
        const usuariosReconciliados = mappedUsers.map(u => {
          if (u.situacao_cautela === 'pendente_devolucao' && !activeCautelasSet.has(u.matricula)) {
            usuariosParaRehabilitar.push(u.matricula);
            return { ...u, situacao_cautela: 'apto' as const };
          }
          if (u.situacao_cautela === 'apto' && activeCautelasSet.has(u.matricula)) {
            usuariosParaPender.push(u.matricula);
            return { ...u, situacao_cautela: 'pendente_devolucao' as const };
          }
          return u;
        });

        if (usuariosParaRehabilitar.length > 0) {
          console.log('SGBD Auto-Reconciliação: Reabilitando militares sem cautelas ativas:', usuariosParaRehabilitar);
          supabase
            .from('usuarios')
            .update({ situacao_cautela: 'apto' })
            .in('matricula', usuariosParaRehabilitar)
            .then(({ error }) => {
              if (error) console.error('SGBD Erro ao auto-reconciliar situação dos militares:', error);
            });
        }

        if (usuariosParaPender.length > 0) {
          console.log('SGBD Auto-Reconciliação: Marcando policiais com cautela ativa como pendente_devolucao:', usuariosParaPender);
          supabase
            .from('usuarios')
            .update({ situacao_cautela: 'pendente_devolucao' })
            .in('matricula', usuariosParaPender)
            .then(({ error }) => {
              if (error) console.error('SGBD Erro ao auto-reconciliar policiais pendentes:', error);
            });
        }

        usuariosParaExibir = usuariosReconciliados;

        // Auto-reconciliação bidirecional de materiais
        const activeCautelaIdsSet = new Set(
          rawCautelas
            .filter(c => {
              const st = c.status_cautela?.toLowerCase().trim();
              return st === 'ativa' || st === 'atrasada' || st === 'prorrogada';
            })
            .map(c => c.id_cautela)
        );

        const activeMaterialIdsSet = new Set(
          rawItens
            .filter(ci => !ci.estado_devolucao && activeCautelaIdsSet.has(ci.id_cautela))
            .map(ci => ci.id_material)
        );

        const materiaisParaLiberar: string[] = [];
        const materiaisParaCautelar: string[] = [];
        const materiaisReconciliados = rawMaterials.map(m => {
          if (!m.controle_quantidade) {
            if (m.status_atual === 'cautelado' && !activeMaterialIdsSet.has(m.id_material)) {
              materiaisParaLiberar.push(m.id_material);
              return { ...m, status_atual: 'disponivel' as const };
            }
            if (m.status_atual === 'disponivel' && activeMaterialIdsSet.has(m.id_material)) {
              materiaisParaCautelar.push(m.id_material);
              return { ...m, status_atual: 'cautelado' as const };
            }
          }
          return m;
        });

        if (materiaisParaLiberar.length > 0) {
          console.log('SGBD Auto-Reconciliação: Corrigindo materiais órfãos de cautelado para disponivel:', materiaisParaLiberar);
          supabase
            .from('materiais')
            .update({ status_atual: 'disponivel' })
            .in('id_material', materiaisParaLiberar)
            .then(({ error }) => {
              if (error) console.error('SGBD Erro ao auto-reconciliar materiais órfãos:', error);
            });
        }

        if (materiaisParaCautelar.length > 0) {
          console.log('SGBD Auto-Reconciliação: Corrigindo materiais em cautela ativa para cautelado:', materiaisParaCautelar);
          supabase
            .from('materiais')
            .update({ status_atual: 'cautelado' })
            .in('id_material', materiaisParaCautelar)
            .then(({ error }) => {
              if (error) console.error('SGBD Erro ao auto-reconciliar materiais cautelados:', error);
            });
        }

        materiaisParaExibir = materiaisReconciliados;
      } else {
        console.warn('⚠️ SGBD: Contagem em memória diverge do banco. Auto-reconciliação em background ignorada neste ciclo — exibindo dados brutos.');
      }

      // Os setStates e o carregamento da tela SEMPRE executam normalmente
      setUsuarios(usuariosParaExibir);
      setMateriais(materiaisParaExibir);
      setCategorias(categories || []);
      setCautelas(rawCautelas);
      setCautelaItens(rawItens);
      // Na carga sem histórico, mantém na tela os logs e ocorrências já carregados
      if (!semHistorico) {
        setOcorrencias(ocos || []);
      }
      // Sem await: a tela libera sem esperar o histórico.
      // Sem pedido explícito, só baixa os logs se eles ainda não estão completos nem a caminho.
      if ((!semHistorico && !semLogs) || (!logsCompletosRef.current && !logsEmAndamentoRef.current)) carregarLogs();
      setModelosArmas(models || []);
      setArmasParticulares(privateWeapons || []);
      setPendenciasServico(dbPendencias || []);
      setQuarteis(quarteisData || []);

      // Salvar no cache offline local
      if (offlineDb.isDbReady) {
        console.log('SGBD Offline: Atualizando cache local SQLite com novos dados online...');
        const pinNaFila = new Set([...pinNaFilaAntes, ...(await matriculasComPinNaFila())]);
        offlineDb.salvarUsuariosLocal(users || [], pinNaFila);
        offlineDb.salvarMateriaisLocal(materials || []);
        offlineDb.salvarCautelasLocal(cautelasData || []);
        offlineDb.salvarCautelaItensLocal(items || []);
      }
      setDbError(null);
      return { status: 'ok' };
    } catch (error: any) {
      console.error('Erro ao buscar dados do Supabase:', error);
      const mensagem = error.message || 'Erro de conexão com o Supabase.';
      // Falha em carga silenciosa não bloqueia a tela: os dados anteriores continuam valendo
      if (!isSilent) setDbError(mensagem);
      // Se os logs nem começaram a vir, não deixa a tela deles em "Carregando" para sempre
      if (!semHistorico && !logsEmAndamentoRef.current) {
        setLogsStatus(prev => (prev === 'pronto' ? prev : navigator.onLine ? 'erro' : 'sem_internet'));
      }
      return { status: 'erro', erro: mensagem };
    } finally {
      if (!isSilent) setIsLoading(false);
      isFetchingRef.current = false;
      if (enabledRef.current) setDadosCarregados(true);
    }
  };

  useEffect(() => {
    if (!enabled) return;
    // Carga com spinner. Na primeira vez traz os logs; ao voltar a internet, não os baixa de novo.
    fetchData(false, false, true);

    // Inscreve nos eventos em tempo real do Supabase com atualização delta granular (sem re-baixar 11 tabelas)
    const channel = supabase
      .channel('reserva-realtime-sync')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public' },
        (payload: any) => {
          const { table, eventType, new: newRecord, old: oldRecord } = payload;
          console.log(`SGBD Realtime Delta: [${table}] ${eventType}`);

          if (table === 'materiais' && newRecord) {
            if (eventType === 'UPDATE' || eventType === 'INSERT') {
              setMateriais(prev => {
                const idx = prev.findIndex(m => m.id_material === newRecord.id_material);
                if (idx >= 0) {
                  const updated = [...prev];
                  updated[idx] = { ...updated[idx], ...newRecord };
                  return updated;
                }
                return [...prev, newRecord];
              });
              offlineDb.atualizarMaterialLocal(newRecord);
            }
          } else if (table === 'cautelas') {
            if (eventType === 'INSERT' && newRecord) {
              setCautelas(prev => {
                if (prev.some(c => c.id_cautela === newRecord.id_cautela)) return prev;
                return [newRecord, ...prev];
              });
            } else if (eventType === 'UPDATE' && newRecord) {
              setCautelas(prev => prev.map(c => c.id_cautela === newRecord.id_cautela ? { ...c, ...newRecord } : c));
            } else if (eventType === 'DELETE') {
              const delId = oldRecord?.id_cautela || newRecord?.id_cautela;
              if (delId) setCautelas(prev => prev.filter(c => c.id_cautela !== delId));
            }
          } else if (table === 'cautela_itens') {
            if (eventType === 'INSERT' && newRecord) {
              setCautelaItens(prev => {
                if (prev.some(ci => ci.id_cautela_item === newRecord.id_cautela_item)) return prev;
                return [...prev, newRecord];
              });
            } else if (eventType === 'UPDATE' && newRecord) {
              setCautelaItens(prev => prev.map(ci => ci.id_cautela_item === newRecord.id_cautela_item ? { ...ci, ...newRecord } : ci));
            } else if (eventType === 'DELETE') {
              const delId = oldRecord?.id_cautela_item || newRecord?.id_cautela_item;
              if (delId) setCautelaItens(prev => prev.filter(ci => ci.id_cautela_item !== delId));
            }
          } else if (table === 'usuarios' && newRecord) {
            if (eventType === 'UPDATE' || eventType === 'INSERT') {
              setUsuarios(prev => {
                const idx = prev.findIndex(u => u.matricula === newRecord.matricula);
                if (idx >= 0) {
                  const updated = [...prev];
                  updated[idx] = { ...updated[idx], ...newRecord, senha_hash: '' };
                  return updated;
                }
                return [...prev, { ...newRecord, senha_hash: '' }];
              });
              offlineDb.atualizarUsuarioLocal(newRecord);
            }
          } else if (table === 'auditoria_logs' && newRecord) {
            if (eventType === 'INSERT') {
              if (logsEmAndamentoRef.current) logsDaSessaoRef.current.add(newRecord.id_log);
              setAuditoriaLogs(prev => {
                if (prev.some(l => l.id_log === newRecord.id_log)) return prev;
                return [newRecord, ...prev];
              });
            }
          } else if (table === 'ocorrencias' && newRecord) {
            if (eventType === 'INSERT') {
              setOcorrencias(prev => [newRecord, ...prev]);
            } else if (eventType === 'UPDATE') {
              setOcorrencias(prev => prev.map(o => o.id_ocorrencia === newRecord.id_ocorrencia ? { ...o, ...newRecord } : o));
            }
          } else if (table === 'pendencias_servico' && newRecord) {
            if (eventType === 'INSERT') {
              setPendenciasServico(prev => [newRecord, ...prev]);
            } else if (eventType === 'UPDATE') {
              setPendenciasServico(prev => prev.map(p => p.id_pendencia === newRecord.id_pendencia ? { ...p, ...newRecord } : p));
            }
          }
        }
      )
      .subscribe((status) => {
        console.log('SGBD Realtime status da inscrição:', status);
        if (status === 'SUBSCRIBED') {
          if (wasDisconnectedRef.current) {
            console.log('SGBD Realtime: Conexão restabelecida! Executando alinhamento silencioso em background...');
            fetchData(true, false, true);
            wasDisconnectedRef.current = false;
          }
        } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          wasDisconnectedRef.current = true;
        }
      });

    // Rede de segurança: Heartbeat silencioso a cada 60 minutos, sem logs nem ocorrências.
    // Para ver na hora o que foi feito fora desta máquina existe o botão "Atualizar dados".
    const heartbeatInterval = setInterval(() => {
      console.log('SGBD Heartbeat: Verificação periódica de integridade em segundo plano (silenciosa)...');
      fetchData(true, true);
    }, 60 * 60 * 1000);

    return () => {
      clearInterval(heartbeatInterval);
      supabase.removeChannel(channel);
    };
  }, [enabled, activeArmeiroMatricula, quartelId, isOnline, offlineDb.isDbReady]);

  useEffect(() => {
    if (enabled && isOnline && logsStatus === 'sem_internet') carregarLogs();
  }, [enabled, isOnline, logsStatus]);

  // ---- TRIGGERS DE LOG DE AUDITORIA ----
  const registrarLogAuditoria = (executor: string, tipo: AuditoriaLog['tipo_evento'], detalhes: string, overrideQuartelId?: string | null) => {
    const targetQuartelId = overrideQuartelId !== undefined ? overrideQuartelId : (quartelId || null);
    const novoLog: AuditoriaLog = {
      id_log: gerarIdUnico('LOG'),
      data_hora: new Date().toISOString(),
      matricula_executor: executor,
      tipo_evento: tipo,
      detalhes: detalhes,
      id_quartel: targetQuartelId || undefined
    };

    // Update local state instantly
    logsDaSessaoRef.current.add(novoLog.id_log);
    setAuditoriaLogs(prev => [novoLog, ...prev]);

    // Montar o objeto de insert incluindo id_quartel se disponível
    const logToInsert: any = { ...novoLog };
    if (targetQuartelId) logToInsert.id_quartel = targetQuartelId;

    // Update Supabase in background or enqueue offline
    if (!isOnline) {
      enfileirarEAtualizar('SALVAR_LOG_AUDITORIA', { logToInsert });
    } else {
      supabase.from('auditoria_logs').insert(logToInsert).then(({ error }) => {
        if (error) console.error('Erro ao sincronizar auditoria_logs:', error);
      });
    }
  };

  // Depois de reset ou restauração, a lista antiga de logs não vale mais
  const esvaziarLogs = () => {
    logsSessaoRef.current++;
    logsEmAndamentoRef.current = null;
    logsRodarDeNovoRef.current = false;
    logsDaSessaoRef.current.clear();
    ultimaCargaLogsRef.current = null;
    logsCompletosRef.current = false;
    setAuditoriaLogs([]);
    setLogsStatus('carregando');
  };

  // ---- RESETAR BANCO DE DADOS PARA ESTADO INICIAL ----
  const resetDatabase = async () => {
    try {
      setIsLoading(true);

      // 1. Limpar todas as tabelas em ordem reversa de chaves estrangeiras
      await supabase.from('cautela_itens').delete().neq('id_cautela_item', '');
      await supabase.from('cautelas').delete().neq('id_cautela', '');
      await supabase.from('armas_particulares').delete().neq('id_particular', '');
      await supabase.from('pendencias_servico').delete().neq('id_pendencia', '');
      await supabase.from('materiais').delete().neq('id_material', '');
      await supabase.from('categorias').delete().neq('id_categoria', '');
      await supabase.from('ocorrencias').delete().neq('id_ocorrencia', '');
      await supabase.from('auditoria_logs').delete().neq('id_log', '');
      await supabase.from('usuarios').delete().neq('matricula', '');
      await supabase.from('modelos_armas').delete().neq('modelo', '');

      // 2. Inserir dados mockados iniciais sequencialmente por causa das chaves estrangeiras (FK)
      
      // Estágio 1: Tabelas Base / Independentes
      const { error: errU } = await supabase.from('usuarios').insert(mockUsuarios);
      if (errU) {
        console.error('Falha ao inserir usuários no reset:', errU);
        throw new Error(`Tabela usuarios: ${errU.message} (${errU.details || ''})`);
      }

      const { error: errC } = await supabase.from('categorias').insert(mockCategorias);
      if (errC) {
        console.error('Falha ao inserir categorias no reset:', errC);
        throw new Error(`Tabela categorias: ${errC.message} (${errC.details || ''})`);
      }

      const { error: errModels } = await supabase.from('modelos_armas').insert(defaultModelosArmas);
      if (errModels) {
        console.error('Falha ao inserir modelos_armas no reset:', errModels);
        throw new Error(`Tabela modelos_armas: ${errModels.message} (${errModels.details || ''})`);
      }

      // Estágio 2: Materiais (Depende de Categorias)
      const { error: errMat } = await supabase.from('materiais').insert(mockMateriais);
      if (errMat) {
        console.error('Falha ao inserir materiais no reset:', errMat);
        throw new Error(`Tabela materiais: ${errMat.message} (${errMat.details || ''})`);
      }

      // Estágio 3: Cautelas, Logs, Ocorrências (Dependem de Usuários e/ou Materiais)
      const { error: errCautelasData } = await supabase.from('cautelas').insert(mockCautelas);
      if (errCautelasData) {
        console.error('Falha ao inserir cautelas no reset:', errCautelasData);
        throw new Error(`Tabela cautelas: ${errCautelasData.message} (${errCautelasData.details || ''})`);
      }

      const { error: errLogsData } = await supabase.from('auditoria_logs').insert(mockAuditoriaLogs);
      if (errLogsData) {
        console.error('Falha ao inserir logs de auditoria no reset:', errLogsData);
        throw new Error(`Tabela auditoria_logs: ${errLogsData.message} (${errLogsData.details || ''})`);
      }

      const { error: errOcosData } = await supabase.from('ocorrencias').insert(mockOcorrencias);
      if (errOcosData) {
        console.error('Falha ao inserir ocorrencias no reset:', errOcosData);
        throw new Error(`Tabela ocorrencias: ${errOcosData.message} (${errOcosData.details || ''})`);
      }

      // Estágio 4: Cautela Itens (Depende de Cautelas e Materiais)
      const { error: errItemsData } = await supabase.from('cautela_itens').insert(mockCautelaItens);
      if (errItemsData) {
        console.error('Falha ao inserir itens de cautela no reset:', errItemsData);
        throw new Error(`Tabela cautela_itens: ${errItemsData.message} (${errItemsData.details || ''})`);
      }

      console.log('SGBD: Reset de banco de dados efetuado com sucesso!');
      esvaziarLogs();
      await fetchData();
    } catch (error: any) {
      console.error('Falha crítica no reset de banco de dados do Supabase:', error);
      setDbError(error.message);
    } finally {
      setIsLoading(false);
    }
  };

  // ---- RESTAURAR BANCO DE DADOS A PARTIR DE BACKUP JSON ----
  const importarBackupDatabase = async (backupData: any) => {
    try {
      setIsLoading(true);

      if (!backupData || typeof backupData !== 'object') {
        throw new Error('Formato de backup inválido.');
      }

      // Validar chaves essenciais para evitar corromper o banco
      const chavesObrigatorias = ['usuarios', 'categorias', 'materiais', 'cautelas', 'cautela_itens'];
      for (const chave of chavesObrigatorias) {
        if (!Array.isArray(backupData[chave])) {
          throw new Error(`O backup está incompleto ou inválido: chave "${chave}" não encontrada.`);
        }
      }

      // 1. Limpar todas as tabelas em ordem reversa de chaves estrangeiras
      const cleanTable = async (tableName: string, colName: string, dummyVal: string = '') => {
        const { error } = await supabase.from(tableName).delete().neq(colName, dummyVal);
        if (error) throw new Error(`Falha ao limpar tabela ${tableName}: ${error.message}`);
      };

      await cleanTable('cautela_itens', 'id_cautela_item');
      await cleanTable('cautelas', 'id_cautela');
      await cleanTable('armas_particulares', 'id_particular', '00000000-0000-0000-0000-000000000000');
      await cleanTable('pendencias_servico', 'id_pendencia', '00000000-0000-0000-0000-000000000000');
      await cleanTable('materiais', 'id_material');
      await cleanTable('categorias', 'id_categoria');
      await cleanTable('ocorrencias', 'id_ocorrencia');
      await cleanTable('auditoria_logs', 'id_log');
      await cleanTable('usuarios', 'matricula');
      await cleanTable('modelos_armas', 'modelo');

      const contemQuarteis = Array.isArray(backupData.quarteis);
      if (contemQuarteis) {
        await cleanTable('quarteis', 'id', '00000000-0000-0000-0000-000000000000');
      }

      // 2. Inserir sequencialmente respeitando as chaves estrangeiras

      // Estágio 0: Quarteis (Independente)
      if (contemQuarteis && backupData.quarteis.length > 0) {
        const { error: errQ } = await supabase.from('quarteis').insert(backupData.quarteis);
        if (errQ) throw new Error(`Erro ao importar quarteis: ${errQ.message}`);
      }

      // Estágio 1: Tabelas Base / Independentes
      if (backupData.usuarios && backupData.usuarios.length > 0) {
        const { error: errU } = await supabase.from('usuarios').insert(backupData.usuarios);
        if (errU) throw new Error(`Erro ao importar usuarios: ${errU.message}`);
      }

      if (backupData.categorias && backupData.categorias.length > 0) {
        const { error: errC } = await supabase.from('categorias').insert(backupData.categorias);
        if (errC) throw new Error(`Erro ao importar categorias: ${errC.message}`);
      }

      if (backupData.modelos_armas && backupData.modelos_armas.length > 0) {
        const { error: errModels } = await supabase.from('modelos_armas').insert(backupData.modelos_armas);
        if (errModels) throw new Error(`Erro ao importar modelos_armas: ${errModels.message}`);
      }

      // Estágio 2: Materiais (Depende de Categorias)
      if (backupData.materiais && backupData.materiais.length > 0) {
        const { error: errM } = await supabase.from('materiais').insert(backupData.materiais);
        if (errM) throw new Error(`Erro ao importar materiais: ${errM.message}`);
      }

      // Estágio 3: Cautelas, Logs, Ocorrências (Dependem de Usuários e/ou Materiais)
      if (backupData.cautelas && backupData.cautelas.length > 0) {
        const { error: errCaut } = await supabase.from('cautelas').insert(backupData.cautelas);
        if (errCaut) throw new Error(`Erro ao importar cautelas: ${errCaut.message}`);
      }

      if (backupData.armas_particulares && backupData.armas_particulares.length > 0) {
        const { error: errPart } = await supabase.from('armas_particulares').insert(backupData.armas_particulares);
        if (errPart) throw new Error(`Erro ao importar armas_particulares: ${errPart.message}`);
      }

      if (backupData.pendencias_servico && backupData.pendencias_servico.length > 0) {
        const { error: errPend } = await supabase.from('pendencias_servico').insert(backupData.pendencias_servico);
        if (errPend) throw new Error(`Erro ao importar pendencias_servico: ${errPend.message}`);
      }

      if (backupData.auditoria_logs && backupData.auditoria_logs.length > 0) {
        const { error: errLogs } = await supabase.from('auditoria_logs').insert(backupData.auditoria_logs);
        if (errLogs) throw new Error(`Erro ao importar auditoria_logs: ${errLogs.message}`);
      }

      if (backupData.ocorrencias && backupData.ocorrencias.length > 0) {
        const { error: errOcos } = await supabase.from('ocorrencias').insert(backupData.ocorrencias);
        if (errOcos) throw new Error(`Erro ao importar ocorrencias: ${errOcos.message}`);
      }

      // Estágio 4: Cautela Itens (Depende de Cautelas e Materiais)
      if (backupData.cautela_itens && backupData.cautela_itens.length > 0) {
        const { error: errItems } = await supabase.from('cautela_itens').insert(backupData.cautela_itens);
        if (errItems) throw new Error(`Erro ao importar cautela_itens: ${errItems.message}`);
      }

      // Re-fetch clean data to synchronize local state
      esvaziarLogs();
      await fetchData();

      registrarLogAuditoria(
        '7317573',
        'cadastro_militar',
        `Restauração completa do banco de dados realizada com sucesso a partir de arquivo de backup JSON.`
      );

      return { success: true };
    } catch (error: any) {
      console.error('Erro ao importar backup no Supabase:', error);
      alert('Erro ao restaurar backup remoto:\n' + error.message);
      setIsLoading(false);
      throw error;
    }
  };

  const adicionarCategoria = (novaCategoria: Categoria) => {
    setCategorias(prev => [...prev, novaCategoria]);

    supabase.from('categorias').insert(novaCategoria).then(({ error }) => {
      if (error) console.error('Erro ao sincronizar categorias:', error);
    });

    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
    registrarLogAuditoria(
      armeiroSvc,
      'cadastro_militar',
      `Nova categoria regulamentar cadastrada: ${novaCategoria.nome} (ID: ${novaCategoria.id_categoria}).`
    );
  };

  // ---- CADASTRO DE SENHA DO PRIMEIRO ACESSO ----
  const cadastrarSenha = (matricula: string, novaSenhaInput: string) => {
    hashSHA256(novaSenhaInput).then(hashed => {
      const usuariosAtualizados = usuarios.map(u => {
        if (u.matricula === matricula) {
          return { ...u, senha_hash: hashed };
        }
        return u;
      });
      setUsuarios(usuariosAtualizados);

      if (!isOnline) {
        enfileirarEAtualizar('CADASTRAR_SENHA', { matricula, hashed });
        if (offlineDb.isDbReady) {
          offlineDb.obterUsuariosLocal().then(localUsers => {
            const updated = localUsers.map(u => {
              if (u.matricula === matricula) {
                return { ...u, senha_hash: hashed };
              }
              return u;
            });
            offlineDb.salvarUsuariosLocal(updated);
          });
        }
      } else {
        supabase.from('usuarios').update({ senha_hash: hashed }).eq('matricula', matricula).then(({ error }) => {
          if (error) console.error('Erro ao salvar nova senha:', error);
        });
      }
    });

    registrarLogAuditoria(
      matricula,
      'login',
      `Senha de 4 dígitos cadastrada com sucesso no primeiro acesso.`
    );
  };

  // Helper para chamar a Edge Function criar-armeiro-auth
  const chamarCriarAcessoArmeiro = async (
    matricula: string,
    senha: string
  ): Promise<{ success: boolean; error?: string; auth_user_id?: string }> => {
    try {
      const matriculaNorm = matricula.trim().toUpperCase();
      const { data, error } = await supabase.functions.invoke('criar-armeiro-auth', {
        body: { matricula: matriculaNorm, senha }
      });

      if (error) {
        let msg = error.message || 'Erro ao chamar função de criação de login.';
        try {
          const corpo = await (error as any).context?.json?.();
          if (corpo && typeof corpo === 'object' && corpo.error) {
            msg = String(corpo.error);
          }
        } catch {
          // ignora se json falhar
        }
        return { success: false, error: msg };
      }

      if (data && data.error) {
        return { success: false, error: String(data.error) };
      }

      if (data?.auth_user_id) {
        setUsuarios(prev => prev.map(u =>
          u.matricula.trim().toUpperCase() === matriculaNorm
            ? { ...u, auth_user_id: data.auth_user_id }
            : u
        ));
        return { success: true, auth_user_id: data.auth_user_id };
      }

      return { success: false, error: 'Resposta inesperada da função de acesso.' };
    } catch (err: any) {
      let msg = err?.message || 'Falha de rede ao ativar acesso do armeiro.';
      try {
        const corpo = await (err as any).context?.json?.();
        if (corpo && typeof corpo === 'object' && corpo.error) {
          msg = String(corpo.error);
        }
      } catch {
        // ignora se json falhar
      }
      return { success: false, error: msg };
    }
  };

  // Ativar acesso de armeiro existente sem login
  const ativarAcessoArmeiro = async (
    matricula: string,
    senha: string
  ): Promise<{ success: boolean; error?: string }> => {
    if (!isOnline) {
      return { success: false, error: 'Ativar o acesso precisa de internet.' };
    }
    if (!senha || senha.length < 6) {
      return { success: false, error: 'A senha precisa ter pelo menos 6 caracteres.' };
    }

    const resultado = await chamarCriarAcessoArmeiro(matricula, senha);
    if (!resultado.success) {
      return { success: false, error: resultado.error || 'Erro ao ativar acesso do armeiro.' };
    }

    const matNorm = matricula.trim().toUpperCase();
    registrarLogAuditoria(
      activeArmeiroMatricula || 'SYS-AM',
      'cadastro_militar',
      `Acesso (login) do armeiro ${matNorm} ativado.`
    );

    return { success: true };
  };

  // ---- CADASTRO DE NOVO POLICIAL MILITAR ----
  const cadastrarPolicial = async (novoPolicial: Usuario): Promise<{ success: boolean; error?: string; aviso?: string }> => {
    if (novoPolicial.perfil === 'armeiro_gestor' && !isOnline) {
      return { success: false, error: 'O cadastro de armeiro precisa de internet (para criar o login dele).' };
    }

    const rawSenha = novoPolicial.senha_hash;
    
    try {
      const hashed = await hashSHA256(rawSenha);
      let finalQuartelId = novoPolicial.perfil === 'admin' ? null : (novoPolicial.id_quartel || quartelId);

      // Tentar obter o id_quartel a partir do armeiro logado caso esteja nulo
      if (!finalQuartelId && activeArmeiroMatricula && novoPolicial.perfil !== 'admin') {
        const armeiroLogado = usuarios.find(u => u.matricula.trim().toUpperCase() === activeArmeiroMatricula.trim().toUpperCase());
        if (armeiroLogado && armeiroLogado.id_quartel) {
          finalQuartelId = armeiroLogado.id_quartel;
        }
      }
      const userToInsert = { 
        ...novoPolicial, 
        senha_hash: hashed,
        id_quartel: finalQuartelId
      };

      if (!isOnline) {
        await enfileirarEAtualizar('CADASTRAR_POLICIAL', { 
          userToInsert, 
          rawSenha 
        });

        if (offlineDb.isDbReady) {
          const localUsers = await offlineDb.obterUsuariosLocal();
          await offlineDb.salvarUsuariosLocal([...localUsers, userToInsert]);
        }

        setUsuarios(prev => [...prev, { ...novoPolicial, id_quartel: finalQuartelId, senha_hash: '' }]);

        registrarLogAuditoria(
          activeArmeiroMatricula || 'SYS-AM',
          'cadastro_militar',
          `Novo ${novoPolicial.perfil === 'armeiro_gestor' ? 'armeiro' : 'policial'} militar cadastrado (Modo Offline): ${novoPolicial.posto_graduacao} ${novoPolicial.nome} (Matrícula: ${novoPolicial.matricula}).`
        );

        return { success: true };
      }

      let { error: insertError } = await supabase.from('usuarios').upsert({
        ...userToInsert,
        deletado_em: null
      });

      if (insertError && (insertError.message?.includes('nome_usuario') || insertError.message?.includes('schema cache'))) {
        console.warn('Coluna nome_usuario não encontrada no Supabase. Executando fallback de cadastro sem nome_usuario...');
        const userSemNome = { ...userToInsert };
        delete userSemNome.nome_usuario;

        const { error: fallbackError } = await supabase.from('usuarios').upsert({
          ...userSemNome,
          deletado_em: null
        });
        insertError = fallbackError;
      }

      if (insertError) {
        console.error('Erro ao cadastrar/reativar policial/armeiro:', insertError);
        return { success: false, error: `Erro ao cadastrar: ${insertError.message}` };
      }

      // Store empty password hash locally so it is not visible in memory listings
      setUsuarios(prev => [...prev, { ...novoPolicial, id_quartel: finalQuartelId, senha_hash: '' }]);

      // Se o usuário cadastrado for armeiro_gestor, chama a Edge Function para criar a conta no Auth e vincular
      if (novoPolicial.perfil === 'armeiro_gestor') {
        const resAcesso = await chamarCriarAcessoArmeiro(novoPolicial.matricula, rawSenha);
        if (!resAcesso.success) {
          const erroMsg = resAcesso.error || 'Erro desconhecido ao ativar acesso.';
          registrarLogAuditoria(
            activeArmeiroMatricula || 'SYS-AM',
            'cadastro_militar',
            `Armeiro ${novoPolicial.matricula} cadastrado SEM acesso: ${erroMsg}`
          );
          return {
            success: true,
            aviso: `Armeiro cadastrado, mas o acesso NÃO foi ativado: ${erroMsg} Use o botão "Ativar acesso" na lista de armeiros.`
          };
        }
      }

      registrarLogAuditoria(
        activeArmeiroMatricula || 'SYS-AM',
        'cadastro_militar',
        `Novo ${novoPolicial.perfil === 'armeiro_gestor' ? 'armeiro' : 'policial'} militar cadastrado: ${novoPolicial.posto_graduacao} ${novoPolicial.nome} (Guerra: ${novoPolicial.nome_de_guerra || 'N/A'}, Matrícula: ${novoPolicial.matricula}, Porte: ${novoPolicial.situacao_cautela.toUpperCase()}).`
      );

      return { success: true };
    } catch (err: any) {
      console.error('Erro interno no cadastro:', err);
      return { success: false, error: err.message || 'Erro inesperado no cadastro.' };
    }
  };


  // ---- EDITAR PERFIL DE USUÁRIO (POLICIAL OU ARMEIRO) ----
  const editarPolicial = async (matricula: string, dadosAtualizados: Partial<Usuario>) => {
    try {
      const payload: any = { ...dadosAtualizados };
      Object.keys(payload).forEach(key => {
        if (payload[key] === undefined) delete payload[key];
      });

      let { error } = await supabase
        .from('usuarios')
        .update(payload)
        .eq('matricula', matricula);

      // Fallback 1: se der erro de foreign key constraint ao tentar atualizar a matrícula (ex: auditoria_logs ou cautelas)
      if (error && (error.message?.includes('foreign key constraint') || error.message?.includes('fkey'))) {
        if (payload.matricula && payload.matricula !== matricula) {
          console.warn('Foreign key constraint impediu a alteração da matrícula no Supabase. Atualizando demais dados...');
          const payloadSemMatricula = { ...payload };
          delete payloadSemMatricula.matricula;

          const { error: retryErr } = await supabase
            .from('usuarios')
            .update(payloadSemMatricula)
            .eq('matricula', matricula);

          if (!retryErr) {
            error = null;
            delete dadosAtualizados.matricula;
          }
        }
      }

      // Fallback 2: caso a coluna nome_usuario ainda não tenha sido criada no banco Supabase
      if (error && (error.message?.includes('nome_usuario') || error.message?.includes('schema cache'))) {
        console.warn('Coluna nome_usuario não encontrada no Supabase. Executando fallback sem nome_usuario...');
        const payloadSemNome = { ...payload };
        delete payloadSemNome.nome_usuario;
        
        const { error: fallbackError } = await supabase
          .from('usuarios')
          .update(payloadSemNome)
          .eq('matricula', matricula);

        error = fallbackError;
      }

      if (error) throw error;

      setUsuarios(prev => prev.map(u => u.matricula === matricula ? { ...u, ...dadosAtualizados } : u));

      const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
      registrarLogAuditoria(
        armeiroSvc,
        'cadastro_militar',
        `Perfil do usuário matricula ${matricula} atualizado: ${Object.keys(dadosAtualizados).join(', ')}`
      );

      return { success: true };
    } catch (error: any) {
      console.error('Erro ao editar policial no Supabase:', error);
      throw error;
    }
  };

  // ---- EXCLUIR PERFIL DE USUÁRIO ----
  const excluirUsuario = async (matricula: string) => {
    try {
      const { error } = await supabase
        .from('usuarios')
        .update({ deletado_em: new Date().toISOString() })
        .eq('matricula', matricula);

      if (error) {
        throw error;
      }

      setUsuarios(prev => prev.filter(u => u.matricula !== matricula));

      const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
      registrarLogAuditoria(
        armeiroSvc,
        'cadastro_militar',
        `Perfil de usuário (Matrícula: ${matricula}) excluído do sistema (soft delete).`
      );

      return { success: true };
    } catch (error: any) {
      console.error('Erro ao excluir usuário no Supabase:', error);
      throw error;
    }
  };

  // ---- SALVAR REGISTRO NO LIVRO DE OCORRÊNCIAS ----
  const salvarOcorrencia = (
    titulo: string, 
    tipo: 'troca_turno' | 'avaria_material' | 'fiscalizacao' | 'outros' | 'conferencia_estoque', 
    descricao: string
  ): OcorrenciaRelatorio => {
    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';

    const novaOco: OcorrenciaRelatorio = {
      id_ocorrencia: gerarIdUnico('OCO'),
      data_hora: new Date().toISOString(),
      titulo: titulo,
      tipo: tipo,
      descricao: descricao,
      matricula_armeiro: armeiroSvc,
      id_quartel: quartelId || undefined
    };

    setOcorrencias(prev => [novaOco, ...prev]);

    const ocoToInsert: any = { ...novaOco };
    if (quartelId) ocoToInsert.id_quartel = quartelId;

    if (!isOnline) {
      enfileirarEAtualizar('SALVAR_OCORRENCIA', { novaOco });
    } else {
      supabase.from('ocorrencias').insert(ocoToInsert).then(({ error }) => {
        if (error) console.error('Erro ao salvar ocorrencia:', error);
      });
    }

    registrarLogAuditoria(
      armeiroSvc,
      'bloqueio_militar',
      `Novo relatório registrado no Livro de Ocorrências: "${titulo}" (Tipo: ${tipo.toUpperCase()}, ID: ${novaOco.id_ocorrencia}).`
    );

    return novaOco;
  };

  // ---- ZERAR SENHA DE MILITAR ----
  // Só informa sucesso depois que o banco devolve a ficha alterada.
  const zerarSenha = async (matricula: string): Promise<{ success: boolean; error?: string; aviso?: string }> => {
    const user = usuarios.find(u => u.matricula === matricula);
    if (!user) return { success: false, error: 'Militar não encontrado.' };
    if (!isOnline) {
      return { success: false, error: 'Sem internet: a senha NÃO foi zerada. Tente quando a conexão voltar.' };
    }
    if (isSyncingRef.current) {
      return { success: false, error: 'Um envio está em andamento: a senha NÃO foi zerada. Aguarde alguns segundos e tente de novo.' };
    }

    const { data, error } = await supabase
      .from('usuarios')
      .update({ senha_hash: '', tentativas_login: 0, bloqueado_ate: null })
      .eq('matricula', matricula)
      .select('matricula');

    if (error) {
      console.error('Erro ao zerar senha:', error);
      return { success: false, error: `Não foi possível confirmar a alteração: ${error.message}` };
    }
    if (!data || data.length === 0) {
      return { success: false, error: 'O banco não alterou a ficha (sem permissão, sessão vencida ou militar sem quartel / de outro quartel). Saia, entre de novo e repita.' };
    }

    setUsuarios(prev => prev.map(u =>
      u.matricula === matricula ? { ...u, senha_hash: '', tentativas_login: 0, bloqueado_ate: null } : u
    ));

    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
    registrarLogAuditoria(
      armeiroSvc,
      'bloqueio_militar',
      `Senha do militar ${user.posto_graduacao} ${user.nome} (Matrícula: ${matricula}) foi zerada pelo armeiro para redefinição no Totem.`
    );

    try {
      // Um PIN antigo ainda na fila desfaria a zeragem ao ser enviado
      for (const item of await offlineDb.obterFilaSincronizacao()) {
        if (item.operacao === 'CADASTRAR_SENHA' && JSON.parse(item.payload).matricula === matricula) {
          await offlineDb.removerTransacaoFila(item.id);
        }
      }
      await carregarFilaSincronizacao();
      await offlineDb.limparSenhaLocal(matricula);
    } catch (err) {
      console.error('Erro ao apagar o PIN guardado neste computador:', err);
      return { success: true, aviso: 'A senha foi zerada no banco, mas o PIN guardado neste computador não foi apagado: sem internet, o PIN antigo ainda pode ser aceito.' };
    }
    return { success: true };
  };

  // ---- ALTERAR SITUAÇÃO DO PORTE ----
  const updatePorte = (matricula: string, novaSituacao: SituacaoMilitar) => {
    const user = usuarios.find(u => u.matricula === matricula);
    if (!user) return;

    const usuariosAtualizados = usuarios.map(u => {
      if (u.matricula === matricula) {
        return { ...u, situacao_cautela: novaSituacao };
      }
      return u;
    });

    setUsuarios(usuariosAtualizados);

    supabase.from('usuarios').update({ situacao_cautela: novaSituacao }).eq('matricula', matricula).then(({ error }) => {
      if (error) console.error('Erro ao atualizar situação do porte:', error);
    });

    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
    registrarLogAuditoria(
      armeiroSvc,
      'bloqueio_militar',
      `Situação de Cautela do militar ${user.posto_graduacao} ${user.nome} (Matrícula: ${matricula}) alterada para ${novaSituacao.toUpperCase()}.`
    );
  };

  // ---- ADICIONAR NOVO MATERIAL AO ESTOQUE ----
  const adicionarMaterial = (novoMaterial: Material) => {
    const existsIndex = materiais.findIndex(m => m.id_material === novoMaterial.id_material);
    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';

    if (existsIndex > -1) {
      // Código retirado volta ao estoque só com a quantidade nova (a antiga já saiu da reserva)
      const estavaRetirado = materiais[existsIndex].status_atual === 'retirado';
      const newQty = (estavaRetirado ? 0 : materiais[existsIndex].quantidade || 0) + (novoMaterial.quantidade || 0);
      const updateFields: Partial<Material> = estavaRetirado
        ? { quantidade: newQty, status_atual: 'disponivel' }
        : { quantidade: newQty };
      const novosMateriais = materiais.map((m, idx) => {
        if (idx === existsIndex) {
          return { ...m, ...updateFields };
        }
        return m;
      });
      setMateriais(novosMateriais);

      supabase.from('materiais').update(updateFields).eq('id_material', novoMaterial.id_material).then(({ error }) => {
        if (error) console.error('Erro ao atualizar quantidade do material:', error);
      });
      
      registrarLogAuditoria(
        armeiroSvc,
        'envio_manutencao',
        `Quantidade incrementada para o material: ${novoMaterial.modelo} (Código: ${novoMaterial.id_material}). Adicionado: ${novoMaterial.quantidade}. Novo total: ${newQty}.`
      );
    } else {
      // Incluir id_quartel ao inserir novo material
      const materialToInsert: any = { ...novoMaterial };
      if (quartelId) materialToInsert.id_quartel = quartelId;

      setMateriais(prev => [...prev, materialToInsert]);

      supabase.from('materiais').insert(materialToInsert).then(({ error }) => {
        if (error) console.error('Erro ao cadastrar novo material:', error);
      });

      registrarLogAuditoria(
        armeiroSvc,
        'envio_manutencao',
        `Novo material bélico cadastrado no estoque: ${novoMaterial.modelo} (S/N: ${novoMaterial.id_material}, Calibre: ${novoMaterial.calibre || 'N/A'}, Categoria: ${novoMaterial.id_categoria}).`
      );
    }
  };

  // ---- ALTERAR STATUS OPERACIONAL DE UM MATERIAL ----
  const updateMaterialStatus = (id: string, novoStatus: StatusMaterial) => {
    const mat = materiais.find(m => m.id_material === id);
    if (!mat) return;

    const materiaisAtualizados = materiais.map(m => {
      if (m.id_material === id) {
        return { ...m, status_atual: novoStatus };
      }
      return m;
    });

    setMateriais(materiaisAtualizados);

    supabase.from('materiais').update({ status_atual: novoStatus }).eq('id_material', id).then(({ error }) => {
      if (error) console.error('Erro ao atualizar status do material:', error);
    });

    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
    
    let ev: AuditoriaLog['tipo_evento'] = 'envio_manutencao';
    if (novoStatus === 'disponivel') ev = 'retorno_manutencao';
    else if (novoStatus === 'condenado') ev = 'bloqueio_militar';

    registrarLogAuditoria(
      armeiroSvc,
      ev,
      `Status do material ${mat.modelo} (S/N: ${id}) alterado para ${novoStatus.toUpperCase()}.`
    );
  };

  // ---- CONFIRMAR RETIRADA COM JUSTIFICATIVA ----
  const confirmarRetirada = (id: string, destino: string, quantidade_retirada: number = 1) => {
    const mat = materiais.find(m => m.id_material === id);
    if (!mat) return;

    let newQty = mat.quantidade || 0;
    const materiaisAtualizados = materiais.map(m => {
      if (m.id_material === id) {
        if (m.controle_quantidade) {
          newQty = Math.max(0, (m.quantidade || 0) - quantidade_retirada);
          return { ...m, quantidade: newQty };
        }
        return { ...m, status_atual: 'retirado' as StatusMaterial };
      }
      return m;
    });

    setMateriais(materiaisAtualizados);

    const updateFields = mat.controle_quantidade ? { quantidade: newQty } : { status_atual: 'retirado' };
    supabase.from('materiais').update(updateFields).eq('id_material', id).then(({ error }) => {
      if (error) console.error('Erro ao registrar retirada de material:', error);
    });

    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
    const desc = mat.controle_quantidade 
      ? `Material ${mat.modelo} (Lote: ${id}) - Qtd: ${quantidade_retirada} RETIRADAS do estoque. Destino/Justificativa: "${destino}".`
      : `Material ${mat.modelo} (S/N: ${id}) RETIRADO do estoque. Destino/Justificativa: "${destino}".`;

    registrarLogAuditoria(
      armeiroSvc,
      'envio_manutencao',
      desc
    );
  };

  // ---- CONFIRMAR ENTRADA / ACRESCIMO AO ESTOQUE COM JUSTIFICATIVA ----
  const confirmarEntrada = (id: string, motivo: string, quantidade_entrada: number = 1) => {
    const mat = materiais.find(m => m.id_material === id);
    if (!mat) return;

    let newQty = mat.quantidade || 0;
    const materiaisAtualizados = materiais.map(m => {
      if (m.id_material === id) {
        if (m.controle_quantidade) {
          newQty = (m.quantidade || 0) + quantidade_entrada;
          return { ...m, quantidade: newQty };
        }
        return { ...m, status_atual: 'disponivel' as StatusMaterial };
      }
      return m;
    });

    setMateriais(materiaisAtualizados);

    const updateFields = mat.controle_quantidade ? { quantidade: newQty } : { status_atual: 'disponivel' };
    supabase.from('materiais').update(updateFields).eq('id_material', id).then(({ error }) => {
      if (error) console.error('Erro ao registrar entrada de material:', error);
    });

    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
    const desc = mat.controle_quantidade 
      ? `Material ${mat.modelo} (Lote: ${id}) - Qtd: ${quantidade_entrada} ADICIONADAS ao estoque. Motivo/Origem: "${motivo}". Novo total: ${newQty}.`
      : `Material ${mat.modelo} (S/N: ${id}) REINTEGRADO ao estoque (Disponível). Motivo/Origem: "${motivo}".`;

    registrarLogAuditoria(
      armeiroSvc,
      'retorno_manutencao',
      desc
    );
  };

  // ---- EFETIVAR CAUTELA ----
  const processEfetivarCautela = async (
    matriculaPolicial: string, 
    cartItens: string[], 
    observacoes: string,
    weaponMagazines?: Record<string, number>,
    isPermanent?: boolean,
    radioBatteries?: Record<string, { brand: 'Hytera' | 'Sepura'; qty: number }>,
    isEmergencial?: boolean,
    motivoEmergencial?: string
  ): Promise<Cautela | null> => {
    const user = usuarios.find(u => u.matricula === matriculaPolicial);
    if (!user) return null;

    let idNewCautela = await gerarProximoIdCautela();
    const armeiroSvcMatricula = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || user.matricula;

    const novaCautela: Cautela = {
      id_cautela: idNewCautela,
      matricula_policial: matriculaPolicial,
      matricula_armeiro_retirada: armeiroSvcMatricula,
      data_retirada: new Date().toISOString(),
      previsao_devolucao: isPermanent
        ? new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000).toISOString()
        : new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
      status_cautela: isPermanent ? 'permanente' : 'ativa',
      observacoes_retirada: observacoes,
      is_emergencial: isEmergencial,
      motivo_emergencial: motivoEmergencial,
      id_quartel: quartelId || undefined
    };

    // Construir o payload sanitizado para o Supabase (garantindo compatibilidade de schema)
    const cautelaToInsert: any = {
      id_cautela: idNewCautela,
      matricula_policial: matriculaPolicial,
      matricula_armeiro_retirada: armeiroSvcMatricula,
      data_retirada: novaCautela.data_retirada,
      previsao_devolucao: novaCautela.previsao_devolucao,
      status_cautela: novaCautela.status_cautela,
      observacoes_retirada: observacoes
    };
    if (quartelId) cautelaToInsert.id_quartel = quartelId;
    if (isEmergencial) {
      cautelaToInsert.is_emergencial = true;
      if (motivoEmergencial) cautelaToInsert.motivo_emergencial = motivoEmergencial;
    }

    // Group cart items to handle quantity-based items with .trim() sanitization
    const groupedCart: Record<string, number> = {};
    cartItens.forEach(id => {
      const cleanId = (id || '').trim();
      if (cleanId) {
        groupedCart[cleanId] = (groupedCart[cleanId] || 0) + 1;
      }
    });

    const nowIso = new Date().toISOString();
    const novosItensCautela: CautelaItem[] = [];

    Object.entries(groupedCart).forEach(([idMat, qty]) => {
      const magQty = (weaponMagazines && weaponMagazines[idMat]) || 0;
      const mat = materiais.find(m => m.id_material === idMat);
      const deveIndividualizar = mat?.individualizar_por_unidade ?? false;

      if (deveIndividualizar) {
        for (let i = 0; i < qty; i++) {
          novosItensCautela.push({
            id_cautela_item: gerarIdUnico('ITEM'),
            id_cautela: idNewCautela,
            id_material: idMat.trim(),
            quantidade: 1,
            estado_entrega: 'excelente',
            quantidade_carregadores: i === 0 ? magQty : 0,
            id_quartel: quartelId || undefined,
            criado_em: nowIso
          });
        }
      } else {
        novosItensCautela.push({
          id_cautela_item: gerarIdUnico('ITEM'),
          id_cautela: idNewCautela,
          id_material: idMat.trim(),
          quantidade: qty,
          estado_entrega: 'excelente',
          quantidade_carregadores: magQty,
          id_quartel: quartelId || undefined,
          criado_em: nowIso
        });
      }
    });

    // Adicionar itens de baterias vinculados aos rádios HT (explodindo em N itens unitários se individualizar_por_unidade)
    const batteryDeductions: Record<string, number> = {};
    if (radioBatteries) {
      Object.entries(radioBatteries).forEach(([idMat, bInfo]) => {
        if (cartItens.includes(idMat) && bInfo.qty > 0) {
          const batId = `BAT-${bInfo.brand.trim().toUpperCase()}`;
          batteryDeductions[batId] = (batteryDeductions[batId] || 0) + bInfo.qty;
          const batMat = materiais.find(m => m.id_material === batId);
          const deveIndividualizar = batMat?.individualizar_por_unidade ?? true;

          if (deveIndividualizar) {
            for (let i = 0; i < bInfo.qty; i++) {
              novosItensCautela.push({
                id_cautela_item: gerarIdUnico('ITEM-BAT'),
                id_cautela: idNewCautela,
                id_material: batId,
                quantidade: 1,
                estado_entrega: 'excelente',
                id_quartel: quartelId || undefined,
                criado_em: nowIso
              });
            }
          } else {
            novosItensCautela.push({
              id_cautela_item: gerarIdUnico('ITEM-BAT'),
              id_cautela: idNewCautela,
              id_material: batId,
              quantidade: bInfo.qty,
              estado_entrega: 'excelente',
              id_quartel: quartelId || undefined,
              criado_em: nowIso
            });
          }
        }
      });
    }

    const materiaisAtualizados = materiais.map(m => {
      if (cartItens.includes(m.id_material)) {
        if (m.controle_quantidade) {
          return m; // Quantity-based remains active in list, total quantity remains invariant
        }
        return { ...m, status_atual: 'cautelado' as StatusMaterial };
      }
      return m;
    });

    // Marcar militar como pendente_devolucao apenas se for cautela diária/normal
    const usuariosAtualizados = usuarios.map(u => {
      if (u.matricula === matriculaPolicial && !isPermanent) {
        return { ...u, situacao_cautela: 'pendente_devolucao' as const };
      }
      return u;
    });

    if (!isOnline) {
      enfileirarEAtualizar('EFETIVAR_CAUTELA', { 
        matriculaPolicial, 
        cartItens, 
        observacoes, 
        weaponMagazines, 
        idNewCautela, 
        novosItensCautela, 
        novaCautela 
      });
      salvarCacheLocalCompleto(
        usuariosAtualizados,
        materiaisAtualizados,
        [novaCautela, ...cautelas],
        [...cautelaItens, ...novosItensCautela]
      );
    } else {
      // Tentar executar via RPC Atômica no Postgres (fn_efetivar_cautela com trava FOR UPDATE)
      const { error: rpcErr } = await supabase.rpc('fn_efetivar_cautela', {
        p_cautela: cautelaToInsert,
        p_itens: novosItensCautela
      });

      if (rpcErr) {
        console.warn('🚨 [FALLBACK OU RETRY] Falha na procedure RPC fn_efetivar_cautela, realizando inserção com proteção:', rpcErr.message);
        
        let insertSuccess = false;
        let lastError: any = null;

        for (let retry = 1; retry <= 3; retry++) {
          const { error: errCautela } = await supabase.from('cautelas').insert(cautelaToInsert);
          if (!errCautela) {
            insertSuccess = true;
            break;
          }
          lastError = errCautela;
          console.warn(`Tentativa ${retry} de salvar cautela direta falhou:`, errCautela.message);

          if (errCautela.code === '23505' || errCautela.message?.includes('cautelas_pkey')) {
            const retryId = await gerarProximoIdCautela();
            idNewCautela = retryId;
            cautelaToInsert.id_cautela = retryId;
            novaCautela.id_cautela = retryId;
            novosItensCautela.forEach(item => { item.id_cautela = retryId; });
          }
        }

        if (!insertSuccess) {
          console.error('Erro definitivo ao salvar nova cautela no Supabase:', lastError);
          alert(`ERRO AO GRAVAR CAUTELA NO BANCO:\n${lastError?.message || 'Falha de comunicação com o banco de dados.'}`);
          return null;
        }

        // Inserir itens da cautela
        const itensToInsert = novosItensCautela.map(item => {
          const itemData: any = { ...item };
          if (quartelId) itemData.id_quartel = quartelId;
          return itemData;
        });

        const { error: errItens } = await supabase.from('cautela_itens').insert(itensToInsert);
        if (errItens) {
          console.error('Erro ao salvar itens da cautela no Supabase:', errItens);
          alert(`ALERTA DE FALHA NO SUPABASE:\nNão foi possível salvar os itens da cautela.\nErro: ${errItens.message}`);
        } else {
          console.log('✔ Cautela e itens salvos com sucesso no Supabase!');
          offlineDb.adicionarCautelaLocal(novaCautela, novosItensCautela);
        }

        const individualMats = cartItens.filter(id => !materiais.find(m => m.id_material === id)?.controle_quantidade);
        if (individualMats.length > 0) {
          await supabase.from('materiais').update({ status_atual: 'cautelado' }).in('id_material', individualMats);
          individualMats.forEach(id => {
            const matObj = materiaisAtualizados.find(m => m.id_material === id);
            if (matObj) offlineDb.atualizarMaterialLocal(matObj);
          });
        }
        if (!isPermanent) {
          await supabase.from('usuarios').update({ situacao_cautela: 'pendente_devolucao' }).eq('matricula', matriculaPolicial);
          const polObj = usuariosAtualizados.find(u => u.matricula === matriculaPolicial);
          if (polObj) offlineDb.atualizarUsuarioLocal(polObj);
        }
      } else {
        console.log('✔ Cautela processada atomicamente via RPC Postgres (fn_efetivar_cautela)!');
        offlineDb.adicionarCautelaLocal(novaCautela, novosItensCautela);

        const individualMats = cartItens.filter(id => !materiais.find(m => m.id_material === id)?.controle_quantidade);
        individualMats.forEach(id => {
          const matObj = materiaisAtualizados.find(m => m.id_material === id);
          if (matObj) offlineDb.atualizarMaterialLocal(matObj);
        });
        if (!isPermanent) {
          const polObj = usuariosAtualizados.find(u => u.matricula === matriculaPolicial);
          if (polObj) offlineDb.atualizarUsuarioLocal(polObj);
        }
      }
    }

    // Update local state
    setCautelas(prev => [novaCautela, ...prev]);
    setCautelaItens(prev => [...prev, ...novosItensCautela]);
    setMateriais(materiaisAtualizados);
    setUsuarios(usuariosAtualizados);

    registrarLogAuditoria(
      armeiroSvcMatricula, 
      'registro_cautela', 
      `Cautela ${novaCautela.id_cautela} autorizada pelo armeiro para o policial ${user.posto_graduacao || ''} ${user.nome_de_guerra || user.nome} (Matrícula: ${matriculaPolicial}). Itens: ${Object.entries(groupedCart).map(([id, qty]) => `${id} (x${qty})`).join(', ')}.`
    );

    if (!isOnline) {
      return {
        ...novaCautela,
        pendente_envio: true
      };
    }

    return novaCautela;
  };

  // ---- EFETIVAR DEVOLUÇÃO ----
  // ---- TRANSFERIR CAUTELA (X -> Y), sem dar baixa ----
  // Precisa de internet: a troca de dono é feita no banco numa única operação (fn_transferir_cautela).
  // Não há "plano B" de atualização direta: se o banco recusar, mostra o motivo real.
  const processTransferirCautela = async (
    cautId: string,
    matriculaDestino: string,
    semSenha: boolean = false,
    motivo: string = ''
  ): Promise<{ success: boolean; error?: string }> => {
    if (!isOnline) {
      return { success: false, error: 'Sem internet. A transferência de cautela só pode ser feita com a internet funcionando.' };
    }

    const cautela = cautelas.find(c => c.id_cautela === cautId);
    if (!cautela) return { success: false, error: 'Cautela não encontrada.' };

    const armeiroResponsavel = activeArmeiroMatricula || 'SYS-AM';
    const origem = cautela.matricula_policial;

    const { data, error } = await supabase.rpc('fn_transferir_cautela', {
      p_id_cautela: cautId,
      p_matricula_destino: matriculaDestino,
      p_sem_senha: semSenha,
      p_motivo: motivo.trim() || null
    });

    if (error) {
      console.error('🚨 fn_transferir_cautela recusou ou falhou:', error.message);
      return { success: false, error: error.message };
    }

    const agoraIso = (data as any)?.data_transferencia || new Date().toISOString();
    const novaPrevisao = (data as any)?.previsao_devolucao || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const cautelasAtualizadas = cautelas.map(c => c.id_cautela !== cautId ? c : {
      ...c,
      matricula_policial: matriculaDestino,
      transferida_de: origem,
      data_transferencia: agoraIso,
      status_cautela: 'prorrogada' as const,
      prorrogada: true,
      data_prorrogacao: agoraIso,
      matricula_armeiro_prorrogacao: armeiroResponsavel,
      previsao_devolucao: novaPrevisao,
      is_emergencial: semSenha ? true : c.is_emergencial,
      motivo_emergencial: semSenha ? (motivo.trim() || c.motivo_emergencial) : c.motivo_emergencial
    });

    const origemTemOutra = cautelasAtualizadas.some(c =>
      c.id_cautela !== cautId &&
      c.matricula_policial === origem &&
      !['devolvida', 'cancelada', 'permanente'].includes(c.status_cautela)
    );

    const usuariosAtualizados = usuarios.map(u => {
      if (u.matricula === matriculaDestino && u.situacao_cautela === 'apto') {
        return { ...u, situacao_cautela: 'pendente_devolucao' as const };
      }
      if (u.matricula === origem && !origemTemOutra && u.situacao_cautela === 'pendente_devolucao') {
        return { ...u, situacao_cautela: 'apto' as const };
      }
      return u;
    });

    setCautelas(cautelasAtualizadas);
    setUsuarios(usuariosAtualizados);
    salvarCacheLocalCompleto(usuariosAtualizados, materiais, cautelasAtualizadas, cautelaItens);

    registrarLogAuditoria(
      armeiroResponsavel,
      'registro_cautela',
      `Transferência de cautela ${cautId}: do militar ${origem} para ${matriculaDestino}. ${semSenha ? `SEM SENHA (emergencial)${motivo.trim() ? ` — Motivo: ${motivo.trim()}` : ''}.` : 'Confirmada com a senha do militar de destino.'} Prorrogada por +24h.`
    );

    return { success: true };
  };

  const processDevolucao = (
    cautId: string,
    idsMateriaisDevolvidos: string[], // Aceita tanto id_cautela_item quanto id_material legado
    claimConditions: Record<string, CondicaoUso>, 
    observacoes: string, 
    prorrogar: boolean = false,
    returnedQuantities?: Record<string, number>,
    consumedQuantities?: Record<string, number>
  ) => {
    const cautelaParaBaixa = cautelas.find(c => c.id_cautela === cautId);
    if (!cautelaParaBaixa) return;

    const armeiroResponsavel = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
    const agora = new Date().toISOString();

    // 2. Atualizar a condição de devolução de cada item na CautelaItem, suportando devolução parcial e consumo
    let novosCautelaItens = [...cautelaItens];
    const activeItemsMap = new Map<string, CautelaItem>();
    novosCautelaItens.forEach(ci => {
      activeItemsMap.set(ci.id_cautela_item, { ...ci });
    });

    const returnedMaterialIdsSet = new Set<string>();

    idsMateriaisDevolvidos.forEach(idOrKey => {
      // 1. Localizar o item de cautela correspondente (por id_cautela_item ou fallback por id_material)
      let ci = activeItemsMap.get(idOrKey);
      if (!ci || ci.id_cautela !== cautId || ci.estado_devolucao) {
        ci = Array.from(activeItemsMap.values()).find(
          item => item.id_cautela === cautId && item.id_material === idOrKey && !item.estado_devolucao
        );
      }
      if (!ci) return;

      const itemKey = ci.id_cautela_item;
      const matId = ci.id_material;
      returnedMaterialIdsSet.add(matId);

      const mat = materiais.find(m => m.id_material === matId);
      const condition = claimConditions?.[itemKey] || claimConditions?.[matId] || 'em_condicoes_de_uso';

      // ROTEAMENTO ESTRITO:
      // A) Material Individualizado por Unidade (Baterias de rádio HT e acessórios unitários)
      if (mat?.individualizar_por_unidade) {
        if (ci.quantidade === 1) {
          // Baixa unitária direta
          activeItemsMap.set(itemKey, {
            ...ci,
            estado_devolucao: condition
          });
        } else {
          // Fallback para registro legado com quantidade agregada > 1
          const qtyToReturn = (returnedQuantities?.[itemKey] ?? returnedQuantities?.[matId]) ?? ci.quantidade;
          if (qtyToReturn >= ci.quantidade) {
            activeItemsMap.set(itemKey, {
              ...ci,
              estado_devolucao: condition
            });
          } else if (qtyToReturn > 0) {
            activeItemsMap.set(itemKey, {
              ...ci,
              quantidade: ci.quantidade - qtyToReturn
            });
            const newIdDev = gerarIdUnico('ITEM-DEV');
            activeItemsMap.set(newIdDev, {
              ...ci,
              id_cautela_item: newIdDev,
              quantidade: qtyToReturn,
              estado_devolucao: condition,
              criado_em: agora
            });
          }
        }
      }
      // B) Material em Lote / Coletivo com suporte a consumo (Munições)
      else if (mat?.controle_quantidade) {
        const qtyToReturn = (returnedQuantities?.[itemKey] ?? returnedQuantities?.[matId]) ?? ci.quantidade;
        const qtyConsumed = (consumedQuantities?.[itemKey] ?? consumedQuantities?.[matId]) ?? 0;
        const totalProcessed = qtyToReturn + qtyConsumed;

        if (totalProcessed >= ci.quantidade) {
          if (qtyToReturn > 0 && qtyConsumed > 0) {
            activeItemsMap.set(itemKey, {
              ...ci,
              quantidade: qtyToReturn,
              estado_devolucao: condition
            });
            const newId = gerarIdUnico('ITEM-CONS');
            activeItemsMap.set(newId, {
              id_cautela_item: newId,
              id_cautela: cautId,
              id_material: matId,
              quantidade: qtyConsumed,
              estado_entrega: ci.estado_entrega,
              estado_devolucao: 'avariado',
              consumido: true,
              id_quartel: ci.id_quartel,
              criado_em: agora
            });
          } else if (qtyConsumed > 0) {
            activeItemsMap.set(itemKey, {
              ...ci,
              estado_devolucao: 'avariado',
              consumido: true
            });
          } else {
            activeItemsMap.set(itemKey, {
              ...ci,
              estado_devolucao: condition
            });
          }
        } else {
          activeItemsMap.set(itemKey, {
            ...ci,
            quantidade: ci.quantidade - totalProcessed
          });

          if (qtyToReturn > 0) {
            const newIdDev = gerarIdUnico('ITEM-DEV');
            activeItemsMap.set(newIdDev, {
              id_cautela_item: newIdDev,
              id_cautela: cautId,
              id_material: matId,
              quantidade: qtyToReturn,
              estado_entrega: ci.estado_entrega,
              estado_devolucao: condition,
              id_quartel: ci.id_quartel,
              criado_em: agora
            });
          }

          if (qtyConsumed > 0) {
            const newIdCons = gerarIdUnico('ITEM-CONS');
            activeItemsMap.set(newIdCons, {
              id_cautela_item: newIdCons,
              id_cautela: cautId,
              id_material: matId,
              quantidade: qtyConsumed,
              estado_entrega: ci.estado_entrega,
              estado_devolucao: 'avariado',
              consumido: true,
              id_quartel: ci.id_quartel,
              criado_em: agora
            });
          }
        }
      }
      // C) Equipamentos Seriais (Armas, Coletes, Rádios)
      else {
        activeItemsMap.set(itemKey, {
          ...ci,
          estado_devolucao: condition
        });
      }
    });

    // 1. Atualizar materiais correspondentes no estoque (lotes permanecem com carga total invariante)
    const materiaisAtualizados = materiais.map(m => {
      if (returnedMaterialIdsSet.has(m.id_material)) {
        if (m.controle_quantidade) {
          return m; // Carga total permanece invariante (gestão exclusivamente manual)
        }
        return { ...m, status_atual: 'disponivel' as StatusMaterial };
      }
      return m;
    });

    novosCautelaItens = Array.from(activeItemsMap.values());

    // 3. Verificar se todos os itens foram devolvidos
    const todosItensDaCautela = novosCautelaItens.filter(ci => ci.id_cautela === cautId);
    const todosDevolvidos = todosItensDaCautela.every(ci => !!ci.estado_devolucao);

    // 4. Nova previsão (+48h)
    const novaPrevisao = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();

    // 5. Atualizar Cautela
    const returnedSummary = idsMateriaisDevolvidos.map(idOrKey => {
      const ci = activeItemsMap.get(idOrKey);
      const label = ci ? `${ci.id_material}` : idOrKey;
      const qtyRet = returnedQuantities?.[idOrKey];
      const qtyCons = consumedQuantities?.[idOrKey];
      const parts = [];
      if (qtyRet !== undefined) parts.push(`Dev: ${qtyRet}`);
      if (qtyCons !== undefined && qtyCons > 0) parts.push(`Cons: ${qtyCons}`);
      return `${label} (${parts.join(', ') || 'Total'})`;
    }).join(', ');

    const baseObs = idsMateriaisDevolvidos.length > 0
      ? `[Baixa Parcial] Itens: ${returnedSummary}. Obs: ${observacoes}`
      : observacoes;

    let updatedCautela: Cautela;

    const cautelasAtualizadas = cautelas.map(c => {
      if (c.id_cautela === cautId) {
        if (todosDevolvidos) {
          updatedCautela = {
            ...c,
            status_cautela: 'devolvida' as const,
            data_devolucao_efetiva: agora,
            matricula_armeiro_devolucao: armeiroResponsavel,
            observacoes_devolucao: observacoes,
            ...(prorrogar || c.prorrogada ? {
              prorrogada: true,
              data_prorrogacao: c.data_prorrogacao || agora,
              matricula_armeiro_prorrogacao: c.matricula_armeiro_prorrogacao || armeiroResponsavel
            } : {})
          };
        } else if (prorrogar) {
          updatedCautela = {
            ...c,
            previsao_devolucao: novaPrevisao,
            status_cautela: 'prorrogada' as const,
            prorrogada: true,
            data_prorrogacao: agora,
            matricula_armeiro_prorrogacao: armeiroResponsavel,
            observacoes_devolucao: c.observacoes_devolucao
              ? `${c.observacoes_devolucao} | [Prorrogado >24h em ${new Date(agora).toLocaleString('pt-BR')}] ${baseObs}`
              : `[Prorrogado >24h em ${new Date(agora).toLocaleString('pt-BR')}] ${baseObs}`
          };
        } else {
          updatedCautela = {
            ...c,
            observacoes_devolucao: c.observacoes_devolucao
              ? `${c.observacoes_devolucao} | ${baseObs}`
              : baseObs
          };
        }
        return updatedCautela;
      }
      return c;
    });

    // 6. Atualizar Militar
    const policialResponsavel = cautelaParaBaixa.matricula_policial;
    const outrasCautelasDiariasAtivas = cautelasAtualizadas.some(c => c.matricula_policial === policialResponsavel && (c.status_cautela === 'ativa' || c.status_cautela === 'atrasada' || c.status_cautela === 'prorrogada'));
    const usuariosAtualizados = usuarios.map(u => {
      if (u.matricula === policialResponsavel && todosDevolvidos && !outrasCautelasDiariasAtivas) {
        return { ...u, situacao_cautela: 'apto' as const };
      }
      return u;
    });

    // Atualizar Estados Locais
    setCautelas(cautelasAtualizadas);
    setMateriais(materiaisAtualizados);
    setCautelaItens(novosCautelaItens);
    setUsuarios(usuariosAtualizados);

    // ---- SINCRONIZAR COM SUPABASE ----
    if (!isOnline) {
      enfileirarEAtualizar('EFETIVAR_DEVOLUCAO', {
        cautId,
        idsMateriaisDevolvidos,
        claimConditions,
        observacoes,
        prorrogar,
        returnedQuantities,
        consumedQuantities,
        agora,
        armeiroResponsavel,
        novosCautelaItens,
        todosDevolvidos,
        policialResponsavel,
        updatedCautela: updatedCautela!
      });
      salvarCacheLocalCompleto(
        usuariosAtualizados,
        materiaisAtualizados,
        cautelasAtualizadas,
        novosCautelaItens
      );
    } else {
      // Sincronizar CautelaItens e Cautela via RPC
      const itensDevolvidosPayload = Array.from(activeItemsMap.values())
        .filter(ci => ci.id_cautela === cautId)
        .map(ci => ({
          id_cautela_item: ci.id_cautela_item,
          id_material: ci.id_material,
          quantidade: ci.quantidade,
          estado_devolucao: ci.estado_devolucao,
          consumido: ci.consumido || false,
          estado_entrega: ci.estado_entrega || 'excelente'
        }));
      
      const statusDevolucao = todosDevolvidos ? 'devolvida' : (prorrogar ? 'prorrogada' : 'ativa');
      const dataDevolucaoVal = todosDevolvidos ? agora : null;
      const observacoesDevolucao = updatedCautela!.observacoes_devolucao;

      supabase.rpc('fn_realizar_devolucao', {
        p_id_cautela: cautId,
        p_matricula_armeiro: armeiroResponsavel,
        p_status_cautela: statusDevolucao,
        p_data_devolucao_efetiva: dataDevolucaoVal,
        p_observacoes_devolucao: observacoesDevolucao || null,
        p_itens_devolvidos: itensDevolvidosPayload
      }).then(({ error: rpcErr }) => {
        if (rpcErr) {
          // Internet caiu no meio do envio: guarda na fila (igual ao modo offline) em vez de perder a baixa
          if (ehErroDeRede(rpcErr)) {
            console.warn('⚠️ Falha de rede ao enviar a devolução. Guardada na fila para envio automático:', rpcErr.message);
            enfileirarEAtualizar('EFETIVAR_DEVOLUCAO', {
              cautId,
              idsMateriaisDevolvidos,
              claimConditions,
              observacoes,
              prorrogar,
              returnedQuantities,
              consumedQuantities,
              agora,
              armeiroResponsavel,
              novosCautelaItens,
              todosDevolvidos,
              policialResponsavel,
              updatedCautela: updatedCautela!
            });
            salvarCacheLocalCompleto(
              usuariosAtualizados,
              materiaisAtualizados,
              cautelasAtualizadas,
              novosCautelaItens
            );
            return;
          }

          console.error('🚨 A fn_realizar_devolucao recusou ou falhou (usando atualização direta como contingência). Motivo:', rpcErr.message);

          idsMateriaisDevolvidos.forEach(idMat => {
            const matObj = materiaisAtualizados.find(m => m.id_material === idMat);
            if (matObj && !matObj.controle_quantidade) {
              supabase.from('materiais').update({ status_atual: matObj.status_atual }).eq('id_material', idMat).then(({ error }) => {
                if (error) console.error(`Erro ao atualizar material ${idMat} no Supabase:`, error);
              });
            }
          });

          const cautObj = cautelasAtualizadas.find(c => c.id_cautela === cautId);
          if (cautObj) {
            supabase.from('cautelas').update(cautObj).eq('id_cautela', cautId).then(({ error }) => {
              if (error) console.error('Erro ao atualizar cautela no Supabase:', error);
            });
          }
          if (todosDevolvidos && !outrasCautelasDiariasAtivas) {
            supabase.from('usuarios').update({ situacao_cautela: 'apto' }).eq('matricula', policialResponsavel).then(({ error }) => {
              if (error) console.error('Erro ao reabilitar militar no Supabase:', error);
            });
          }
        } else {
          console.log('✔ Devolução processada atomicamente via RPC Postgres (fn_realizar_devolucao)!');
        }
      });
    }

    // Logs de consumo adicionais
    if (consumedQuantities) {
      Object.entries(consumedQuantities).forEach(([idMat, qty]) => {
        if (qty > 0) {
          const mat = materiais.find(m => m.id_material === idMat);
          registrarLogAuditoria(
            armeiroResponsavel,
            'registro_devolucao',
            `Consumo de munição registrado: ${qty} unidades do material ${mat?.modelo || idMat} consumidas pelo militar na cautela ${cautId}.`
          );
        }
      });
    }

    const prorrogouStr = prorrogar && !todosDevolvidos ? 'SIM — Nova previsão: +48h' : 'NÃO';
    registrarLogAuditoria(
      armeiroResponsavel,
      'registro_devolucao',
      `Baixa de Cautela efetuada para ${cautId} (Militar: ${policialResponsavel}). Itens processados: ${idsMateriaisDevolvidos.join(', ') || 'Nenhum'}. Cautela concluída: ${todosDevolvidos ? 'SIM' : 'NÃO'}. Prorrogada >24h: ${prorrogouStr}.`
    );
  };

  const adicionarArmaParticular = async (novoItem: Omit<ArmaParticular, 'id_particular' | 'data_deposito' | 'status'>) => {
    const idNew = (typeof crypto !== 'undefined' && crypto.randomUUID) 
      ? crypto.randomUUID() 
      : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
          const r = Math.random() * 16 | 0;
          return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });
    const itemToInsert: ArmaParticular = {
      ...novoItem,
      id_particular: idNew,
      data_deposito: new Date().toISOString(),
      status: 'guardado',
      id_quartel: quartelId || undefined
    };

    setArmasParticulares(prev => [itemToInsert, ...prev]);

    const { error } = await supabase.from('armas_particulares').insert(itemToInsert);
    if (error) {
      console.error('Erro ao sincronizar armas_particulares:', error);
      throw new Error(error.message);
    }

    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
    registrarLogAuditoria(
      armeiroSvc,
      'registro_cautela',
      `Depósito de armamento particular cadastrado para o policial ${novoItem.matricula_policial}. Item: ${novoItem.modelo} (Tipo: ${novoItem.tipo_item.toUpperCase()}, S/N: ${novoItem.numero_serie || 'N/A'}).`
    );
  };

  const devolverArmasParticulares = async (idsParticulares: string[], matriculaPolicial: string) => {
    const agora = new Date().toISOString();
    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';

    setArmasParticulares(prev => prev.map(ap => {
      if (idsParticulares.includes(ap.id_particular)) {
        return { ...ap, status: 'devolvido', data_devolucao: agora };
      }
      return ap;
    }));

    const { error } = await supabase
      .from('armas_particulares')
      .update({ status: 'devolvido', data_devolucao: agora })
      .in('id_particular', idsParticulares);

    if (error) {
      console.error('Erro ao devolver armas particulares no Supabase:', error);
      throw new Error(error.message);
    }

    registrarLogAuditoria(
      armeiroSvc,
      'registro_devolucao',
      `Restituição/Devolução de armas particulares concluída para o policial ${matriculaPolicial}. Itens devolvidos: ${idsParticulares.join(', ')}.`
    );
  };

  const adicionarPendencia = async (descricao: string) => {
    const idNew = (typeof crypto !== 'undefined' && crypto.randomUUID) 
      ? crypto.randomUUID() 
      : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
          const r = Math.random() * 16 | 0;
          return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });

    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';

    const novaPendencia: PendenciaServico = {
      id_pendencia: idNew,
      descricao: descricao.trim(),
      status: 'aberto',
      data_criacao: new Date().toISOString(),
      matricula_criador: armeiroSvc,
      id_quartel: quartelId || undefined
    };

    setPendenciasServico(prev => [novaPendencia, ...prev]);

    const { error } = await supabase.from('pendencias_servico').insert(novaPendencia);
    if (error) {
      console.error('Erro ao salvar pendência:', error);
      throw new Error(error.message);
    }

    registrarLogAuditoria(
      armeiroSvc,
      'registro_cautela',
      `Pendência registrada: "${descricao.trim().substring(0, 60)}..." (Criada por: ${armeiroSvc}).`
    );
  };

  const resolverPendencia = async (idPendencia: string, resolucao: string) => {
    const agora = new Date().toISOString();
    const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';

    setPendenciasServico(prev => prev.map(p => {
      if (p.id_pendencia === idPendencia) {
        return { 
          ...p, 
          status: 'resolvido', 
          resolucao: resolucao.trim(), 
          data_resolucao: agora, 
          matricula_resolvedor: armeiroSvc 
        };
      }
      return p;
    }));

    const { error } = await supabase
      .from('pendencias_servico')
      .update({ 
        status: 'resolvido', 
        resolucao: resolucao.trim(), 
        data_resolucao: agora, 
        matricula_resolvedor: armeiroSvc 
      })
      .eq('id_pendencia', idPendencia);

    if (error) {
      console.error('Erro ao resolver pendência no Supabase:', error);
      throw new Error(error.message);
    }

    registrarLogAuditoria(
      armeiroSvc,
      'registro_devolucao',
      `Pendência resolvida: ID ${idPendencia.substring(0, 8)}. Solução: "${resolucao.trim().substring(0, 60)}..." (Resolvida por: ${armeiroSvc}).`
    );
  };

  const alterarSenhaArmeiro = async (matricula: string, novaSenha: string): Promise<{ success: boolean; error?: string }> => {
    const matriculaNorm = matricula.trim().toUpperCase();
    console.log('DEBUG [alterarSenhaArmeiro] - Iniciando com matrícula:', { matriculaNorm, activeArmeiroMatricula });
    
    try {
      console.log('DEBUG [alterarSenhaArmeiro] - Buscando usuário ativo...');
      const { data: { user }, error: userError } = await supabase.auth.getUser();
      if (userError) {
        console.error('DEBUG [alterarSenhaArmeiro] - Erro ao obter usuário autenticado:', userError);
        return { success: false, error: `Erro ao obter usuário: ${userError.message}` };
      }

      console.log('DEBUG [alterarSenhaArmeiro] - Usuário obtido:', user);

      if (!user) {
        console.log('DEBUG [alterarSenhaArmeiro] - Sem usuário do Supabase Auth (modo local/fallback de rate limit)');
        if (activeArmeiroMatricula && activeArmeiroMatricula.trim().toUpperCase() === matriculaNorm) {
          console.log('DEBUG [alterarSenhaArmeiro] - Matrícula coincide com o ativo. Salvando localmente no SGBD...');
          const hashed = await hashSHA256(novaSenha);
          const { error: dbError } = await supabase
            .from('usuarios')
            .update({ senha_hash: hashed })
            .eq('matricula', matriculaNorm);

          if (dbError) {
            console.error('DEBUG [alterarSenhaArmeiro] - Erro ao alterar senha localmente no banco:', dbError);
            return { success: false, error: `Erro ao atualizar no banco: ${dbError.message}` };
          }

          setUsuarios(prev => prev.map(u => {
            if (u.matricula.trim().toUpperCase() === matriculaNorm) {
              return { ...u, senha_hash: hashed };
            }
            return u;
          }));

          registrarLogAuditoria(
            matriculaNorm,
            'login',
            `Senha do armeiro (Matrícula: ${matriculaNorm}) alterada com sucesso no banco de dados (modo local).`
          );

          console.log('DEBUG [alterarSenhaArmeiro] - Sucesso no modo local.');
          return { success: true };
        }
        console.warn('DEBUG [alterarSenhaArmeiro] - Acesso negado no modo local.');
        return { success: false, error: 'Usuário não autenticado.' };
      }

      // 2. Buscar a matrícula do usuário logado no banco de dados para validar
      console.log('DEBUG [alterarSenhaArmeiro] - Validando usuário no banco com UUID:', user.id);
      const { data: dbUser, error: dbUserError } = await supabase
        .from('usuarios')
        .select('matricula')
        .eq('auth_user_id', user.id)
        .is('deletado_em', null)
        .single();

      console.log('DEBUG [alterarSenhaArmeiro] - Retorno de validação no banco:', { dbUser, dbUserError });

      if (dbUserError || !dbUser) {
        console.warn('DEBUG [alterarSenhaArmeiro] - Usuário não encontrado pelo UUID. Tentando fallback por email...');
        if (user.email && user.email.toUpperCase().startsWith(matriculaNorm)) {
          const { error: authError } = await supabase.auth.updateUser({ password: novaSenha });
          if (authError) {
            console.error('DEBUG [alterarSenhaArmeiro] - Erro no Auth (fallback email):', authError);
            return { success: false, error: `Erro no Auth: ${authError.message}` };
          }
        } else {
          console.error('DEBUG [alterarSenhaArmeiro] - Falha na validação do usuário logado.');
          return { success: false, error: 'Não foi possível validar as credenciais locais do usuário logado.' };
        }
      } else {
        console.log('DEBUG [alterarSenhaArmeiro] - Usuário validado. Matrícula no banco:', dbUser.matricula);
        if (dbUser.matricula.trim().toUpperCase() === matriculaNorm) {
          console.log('DEBUG [alterarSenhaArmeiro] - Atualizando senha no Supabase Auth...');
          const { error: authError } = await supabase.auth.updateUser({ password: novaSenha });
          if (authError) {
            console.error('DEBUG [alterarSenhaArmeiro] - Erro ao alterar senha no Supabase Auth:', authError);
            return { success: false, error: `Erro no Auth: ${authError.message}` };
          }
        } else {
          console.warn('DEBUG [alterarSenhaArmeiro] - Matrícula logada difere da matrícula alvo.');
          return { success: false, error: 'Você só pode alterar a senha do usuário que está atualmente autenticado.' };
        }
      }

      console.log('DEBUG [alterarSenhaArmeiro] - Atualizando senha_hash na tabela usuarios...');
      const hashed = await hashSHA256(novaSenha);
      const { error: dbError } = await supabase
        .from('usuarios')
        .update({ senha_hash: hashed })
        .eq('matricula', matriculaNorm);

      if (dbError) {
        console.error('DEBUG [alterarSenhaArmeiro] - Erro ao alterar senha no SGBD:', dbError);
        return { success: false, error: `Erro ao atualizar no banco: ${dbError.message}` };
      }

      setUsuarios(prev => prev.map(u => {
        if (u.matricula.trim().toUpperCase() === matriculaNorm) {
          return { ...u, senha_hash: hashed };
        }
        return u;
      }));

      registrarLogAuditoria(
        matriculaNorm,
        'login',
        `Senha do armeiro (Matrícula: ${matriculaNorm}) alterada com sucesso no Auth e banco de dados.`
      );

      console.log('DEBUG [alterarSenhaArmeiro] - Senha alterada com sucesso!');
      return { success: true };
    } catch (err: any) {
      console.error('DEBUG [alterarSenhaArmeiro] - Exceção capturada:', err);
      return { success: false, error: err.message || 'Erro inesperado ao alterar senha.' };
    }
  };

  const adicionarModeloArma = (modelo: string, calibre: string) => {
    const novoModel = { modelo: modelo.trim(), calibre: calibre.trim() };
    if (!modelosArmas.some(m => m.modelo.toLowerCase() === novoModel.modelo.toLowerCase())) {
      setModelosArmas(prev => [...prev, novoModel]);

      supabase.from('modelos_armas').insert(novoModel).then(({ error }) => {
        if (error) console.error('Erro ao adicionar modelo de arma no Supabase:', error);
      });
    }
  };


  // ---- EXCLUIR POLICIAL TOTAL EM CASCATA (ADMIN) ----
  const excluirPolicialTotal = async (matricula: string) => {
    try {
      const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';

      // 1. Obter todas as cautelas deste policial e verificar se possui cautela ativa/pendente
      const cautelasPolicial = cautelas.filter(c => c.matricula_policial === matricula);
      const temCautelaAtiva = cautelasPolicial.some(c => c.status_cautela !== 'devolvida' && (c.status_cautela as string) !== 'cancelada');
      if (temCautelaAtiva) {
        throw new Error(`Não é possível excluir o policial de matrícula ${matricula} pois ele possui cautela(s) ativa(s) ou pendente(s).`);
      }

      const idsCautelas = cautelasPolicial.map(c => c.id_cautela);

      // Se houver cautelas, deletar itens e depois as cautelas
      if (idsCautelas.length > 0) {
        // Deletar cautela_itens
        const { error: errItens } = await supabase
          .from('cautela_itens')
          .delete()
          .in('id_cautela', idsCautelas);
        if (errItens) throw errItens;

        // Deletar as cautelas
        const { error: errCautelas } = await supabase
          .from('cautelas')
          .delete()
          .in('id_cautela', idsCautelas);
        if (errCautelas) throw errCautelas;
      }

      // 2. Deletar logs de auditoria executados por ele (se houver)
      const { error: errLogs } = await supabase
        .from('auditoria_logs')
        .delete()
        .eq('matricula_executor', matricula);
      if (errLogs) {
        console.warn('Aviso ao remover logs de auditoria:', errLogs);
      }
      if (!errLogs) setAuditoriaLogs(prev => prev.filter(l => l.matricula_executor !== matricula));

      // 3. Deletar o usuário de usuários (Soft Delete preservando integridade referencial)
      const { error: errUser } = await supabase
        .from('usuarios')
        .update({ deletado_em: new Date().toISOString() })
        .eq('matricula', matricula);
      if (errUser) throw errUser;

      // 4. Se havia materiais que estavam com status 'cautelado' em cautelas ativas que foram deletadas,
      // devemos marcá-los como 'disponivel'.
      const activeCautelasIds = cautelasPolicial
        .filter(c => c.status_cautela !== 'devolvida')
        .map(c => c.id_cautela);
      
      const itemsInActiveCautelas = cautelaItens.filter(ci => activeCautelasIds.includes(ci.id_cautela));
      const materialIdsToRelease = itemsInActiveCautelas.map(ci => ci.id_material);

      if (materialIdsToRelease.length > 0) {
        const individualMats = materiais.filter(m => materialIdsToRelease.includes(m.id_material) && !m.controle_quantidade);

        if (individualMats.length > 0) {
          const { error: errMats } = await supabase
            .from('materiais')
            .update({ status_atual: 'disponivel' })
            .in('id_material', individualMats.map(m => m.id_material));
          if (errMats) console.error('Erro ao retornar materiais individuais ao estoque:', errMats);
        }
      }

      // 5. Atualizar os estados locais
      setUsuarios(prev => prev.filter(u => u.matricula !== matricula));
      setCautelas(prev => prev.filter(c => c.matricula_policial !== matricula));
      setCautelaItens(prev => prev.filter(ci => !idsCautelas.includes(ci.id_cautela)));
      if (materialIdsToRelease.length > 0) {
        setMateriais(prev => prev.map(m => {
          if (materialIdsToRelease.includes(m.id_material) && !m.controle_quantidade) {
            return { ...m, status_atual: 'disponivel' };
          }
          return m;
        }));
      }

      registrarLogAuditoria(
        armeiroSvc,
        'cadastro_militar',
        `EXCLUSÃO TOTAL (ADMIN): Policial matrícula ${matricula} e todos os seus históricos/cautelas foram removidos permanentemente por intervenção do administrador.`
      );

      return { success: true };
    } catch (error: any) {
      console.error('Erro na exclusão total do policial:', error);
      throw error;
    }
  };

  // ---- EXCLUIR MATERIAL TOTAL EM CASCATA (ADMIN) ----
  const excluirMaterialTotal = async (idMaterial: string) => {
    try {
      const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';

      // 0. Verificar se o material possui alguma cautela ativa/pendente vinculada
      const cautelaItensDoMaterial = cautelaItens.filter(ci => ci.id_material === idMaterial);
      const idsCautelasDoMaterial = cautelaItensDoMaterial.map(ci => ci.id_cautela);
      const temCautelaAtiva = cautelas.some(c => 
        idsCautelasDoMaterial.includes(c.id_cautela) && 
        c.status_cautela !== 'devolvida' && 
        (c.status_cautela as string) !== 'cancelada'
      );

      if (temCautelaAtiva) {
        throw new Error(`Não é possível excluir o material ${idMaterial} pois ele está vinculado a uma cautela ativa ou pendente.`);
      }

      // 1. Deletar do Supabase: materiais (Soft Delete preservando histórico de cautelas já devolvidas)
      const { error: errMaterial } = await supabase
        .from('materiais')
        .update({ deletado_em: new Date().toISOString() })
        .eq('id_material', idMaterial);
      if (errMaterial) throw errMaterial;

      // 3. Atualizar estados locais
      setMateriais(prev => prev.filter(m => m.id_material !== idMaterial));
      setCautelaItens(prev => prev.filter(ci => ci.id_material !== idMaterial));

      registrarLogAuditoria(
        armeiroSvc,
        'envio_manutencao',
        `EXCLUSÃO TOTAL (ADMIN): Material S/N: ${idMaterial} foi removido permanentemente da carga e estoque do paiol pelo administrador.`
      );

      return { success: true };
    } catch (error: any) {
      console.error('Erro ao excluir material do estoque:', error);
      throw error;
    }
  };

  // ---- EXCLUIR CAUTELA TOTAL EM CASCATA (ADMIN) ----
  const excluirCautelaTotal = async (idCautela: string) => {
    try {
      const armeiroSvc = activeArmeiroMatricula || usuarios.find(u => u.perfil === 'armeiro_gestor')?.matricula || 'SYS-AM';
      
      const cautelaObj = cautelas.find(c => c.id_cautela === idCautela);
      if (!cautelaObj) throw new Error('Cautela não encontrada localmente.');

      const itensDaCautela = cautelaItens.filter(ci => ci.id_cautela === idCautela);
      const isAtiva = cautelaObj.status_cautela !== 'devolvida';

      // 1. Restaurar o status dos materiais individuais associados se a cautela ainda estava ativa
      if (isAtiva && itensDaCautela.length > 0) {
        for (const item of itensDaCautela) {
          const mat = materiais.find(m => m.id_material === item.id_material);
          if (mat && !mat.controle_quantidade) {
            const { error: errMat } = await supabase
              .from('materiais')
              .update({ status_atual: 'disponivel' })
              .eq('id_material', item.id_material);
            if (errMat) console.error(`Erro ao restaurar status do material ${item.id_material}:`, errMat);
          }
        }
      }

      // 2. Deletar do Supabase: cautela_itens
      const { error: errItens } = await supabase
        .from('cautela_itens')
        .delete()
        .eq('id_cautela', idCautela);
      if (errItens) throw errItens;

      // 3. Deletar do Supabase: cautelas
      const { error: errCautela } = await supabase
        .from('cautelas')
        .delete()
        .eq('id_cautela', idCautela);
      if (errCautela) throw errCautela;

      // 4. Se o militar ficar sem nenhuma outra cautela diária ativa, garantir que sua situação não seja 'pendente_devolucao'
      const matriculaPolicial = cautelaObj.matricula_policial;
      const outrasCautelasDiariasAtivas = cautelas.filter(c => c.matricula_policial === matriculaPolicial && c.id_cautela !== idCautela && (c.status_cautela === 'ativa' || c.status_cautela === 'atrasada' || c.status_cautela === 'prorrogada'));
      if (outrasCautelasDiariasAtivas.length === 0) {
        const polObj = usuarios.find(u => u.matricula === matriculaPolicial);
        if (polObj && polObj.situacao_cautela === 'pendente_devolucao') {
          const { error: errUser } = await supabase
            .from('usuarios')
            .update({ situacao_cautela: 'apto' })
            .eq('matricula', matriculaPolicial);
          if (errUser) console.error(`Erro ao reabilitar policial ${matriculaPolicial}:`, errUser);
        }
      }

      // 5. Atualizar estados locais
      setCautelas(prev => prev.filter(c => c.id_cautela !== idCautela));
      setCautelaItens(prev => prev.filter(ci => ci.id_cautela !== idCautela));
      if (isAtiva && itensDaCautela.length > 0) {
        setMateriais(prev => prev.map(m => {
          const item = itensDaCautela.find(ci => ci.id_material === m.id_material);
          if (item && !m.controle_quantidade) {
            return { ...m, status_atual: 'disponivel' };
          }
          return m;
        }));
      }
      if (outrasCautelasDiariasAtivas.length === 0) {
        setUsuarios(prev => prev.map(u => {
          if (u.matricula === matriculaPolicial && u.situacao_cautela === 'pendente_devolucao') {
            return { ...u, situacao_cautela: 'apto' };
          }
          return u;
        }));
      }

      registrarLogAuditoria(
        armeiroSvc,
        'registro_devolucao',
        `EXCLUSÃO TOTAL (ADMIN): Registro da guia de cautela ${idCautela} foi apagado do banco de dados pelo administrador. Estoque revertido.`
      );

      return { success: true };
    } catch (error: any) {
      console.error('Erro ao excluir cautela:', error);
      throw error;
    }
  };

  // ---- FUNÇÕES DE GESTÃO DE QUARTEIS (ADMIN) ----
  const fetchQuarteis = async (): Promise<Quartel[]> => {
    const { data, error } = await supabase
      .from('quarteis')
      .select('*')
      .is('deletado_em', null)
      .order('nome', { ascending: true });
    if (error) {
      console.error('Erro ao buscar quarteis:', error);
      return [];
    }
    setQuarteis(data || []);
    return data || [];
  };

  const criarQuartel = async (slug: string, nome: string): Promise<{ success: boolean; error?: string }> => {
    const { data, error } = await supabase
      .from('quarteis')
      .insert({ slug: slug.toLowerCase().replace(/\s+/g, '-'), nome })
      .select()
      .single();
    if (error) return { success: false, error: error.message };
    setQuarteis(prev => [...prev, data]);
    return { success: true };
  };

  const toggleQuartelAtivo = async (idQuartel: string, ativo: boolean): Promise<{ success: boolean; error?: string }> => {
    const { error } = await supabase
      .from('quarteis')
      .update({ ativo })
      .eq('id', idQuartel);
    if (error) return { success: false, error: error.message };
    setQuarteis(prev => prev.map(q => q.id === idQuartel ? { ...q, ativo } : q));
    return { success: true };
  };

  // ---- AUXILIARES DE MODO OFFLINE ----
  const salvarCacheLocalCompleto = async (
    usersList?: Usuario[],
    matsList?: Material[],
    cautsList?: Cautela[],
    itensList?: CautelaItem[]
  ) => {
    if (!offlineDb.isDbReady) return;
    try {
      if (usersList) await offlineDb.salvarUsuariosLocal(usersList);
      if (matsList) await offlineDb.salvarMateriaisLocal(matsList);
      if (cautsList) await offlineDb.salvarCautelasLocal(cautsList);
      if (itensList) await offlineDb.salvarCautelaItensLocal(itensList);
    } catch (err) {
      console.error('Erro ao atualizar cache local SQLite:', err);
    }
  };

  const [isSyncing, setIsSyncing] = useState(false);

  const processarFilaSincronizacao = async (baixarDepois: boolean = true) => {
    if (isSyncing || isSyncingRef.current || !offlineDb.isDbReady || !isOnline) return;

    isSyncingRef.current = true;
    setIsSyncing(true);
    console.log('SGBD Sync: Iniciando processamento da fila de sincronização...');
    
    try {
      const fila = await offlineDb.obterFilaSincronizacao();
      if (fila.length === 0) {
        console.log('SGBD Sync: Nenhum item na fila de sincronização.');
        setIsSyncing(false);
        return;
      }
      
      console.log(`SGBD Sync: Encontrados ${fila.length} itens para sincronizar.`);

      let sincronizados = 0;
      for (const item of fila) {
        if ((item.tentativas || 0) >= 3) {
          console.warn(`SGBD Sync: Item ${item.id} (${item.operacao}) excedeu o limite de 3 tentativas e foi pausado para revisão manual.`);
          setSyncQueueErrors(prev => ({
            ...prev,
            [item.id]: `[Excedeu 3 tentativas] ${item.ultimo_erro || 'Falha recorrente na sincronização'}`
          }));
          continue;
        }

        const payload = JSON.parse(item.payload);
        console.log(`SGBD Sync: Processando item ${item.id} - Operação: ${item.operacao} (Tentativa ${ (item.tentativas || 0) + 1 })`);
        
        let success = false;
        
        try {
          if (item.operacao === 'EFETIVAR_CAUTELA') {
            const { matriculaPolicial, observacoes, idNewCautela, novosItensCautela, novaCautela } = payload;
            
            const cautelaToInsert = payload.cautelaToInsert || {
              id_cautela: idNewCautela,
              matricula_policial: matriculaPolicial,
              matricula_armeiro_retirada: novaCautela?.matricula_armeiro_retirada || activeArmeiroMatricula || 'SYS-AM',
              data_retirada: novaCautela?.data_retirada || new Date().toISOString(),
              previsao_devolucao: novaCautela?.previsao_devolucao || new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
              status_cautela: novaCautela?.status_cautela || 'ativa',
              observacoes_retirada: observacoes || novaCautela?.observacoes_retirada,
              id_quartel: quartelId || undefined
            };

            const { error: rpcErr } = await supabase.rpc('fn_efetivar_cautela', {
              p_cautela: cautelaToInsert,
              p_itens: novosItensCautela
            });

            if (rpcErr) {
              // Verificação explícita de Idempotência para Cautela:
              const isDuplicate = rpcErr.code === '23505' || 
                rpcErr.message?.includes('cautelas_pkey') || 
                rpcErr.message?.includes('duplicate key');

              if (isDuplicate) {
                const { data: cautelaDb } = await supabase
                  .from('cautelas')
                  .select('id_cautela')
                  .eq('id_cautela', idNewCautela)
                  .maybeSingle();

                const { data: itensDb } = await supabase
                  .from('cautela_itens')
                  .select('id_cautela_item')
                  .eq('id_cautela', idNewCautela);

                if (cautelaDb && (itensDb || []).length >= (novosItensCautela || []).length) {
                  console.warn(`SGBD Sync: Cautela ${idNewCautela} e seus itens já existem integralmente no banco. Marcando como sincronizada (Idempotência).`);
                  success = true;
                } else {
                  throw rpcErr;
                }
              } else {
                throw rpcErr;
              }
            } else {
              success = true;
            }
          } 
          else if (item.operacao === 'EFETIVAR_DEVOLUCAO') {
            const { cautId, prorrogar, novosCautelaItens, todosDevolvidos, policialResponsavel, updatedCautela, armeiroResponsavel, agora } = payload;
            
            const activeItemsMap = new Map<string, any>();
            (novosCautelaItens || []).forEach((ci: any) => {
              if (ci.id_cautela === cautId) {
                activeItemsMap.set(ci.id_cautela_item, { ...ci });
              }
            });

            const itensDevolvidosPayload = Array.from(activeItemsMap.values()).map((ci: any) => ({
              id_cautela_item: ci.id_cautela_item,
              id_material: ci.id_material,
              quantidade: ci.quantidade,
              estado_devolucao: ci.estado_devolucao,
              consumido: ci.consumido || false,
              estado_entrega: ci.estado_entrega || 'excelente'
            }));
            
            const statusDevolucao = todosDevolvidos ? 'devolvida' : (prorrogar ? 'prorrogada' : 'ativa');
            const dataDevolucaoVal = todosDevolvidos ? (agora || new Date().toISOString()) : null;
            const armeiroRespVal = armeiroResponsavel || activeArmeiroMatricula || 'SYS-AM';

            const { error: rpcErr } = await supabase.rpc('fn_realizar_devolucao', {
              p_id_cautela: cautId,
              p_matricula_armeiro: armeiroRespVal,
              p_status_cautela: statusDevolucao,
              p_data_devolucao_efetiva: dataDevolucaoVal,
              p_observacoes_devolucao: updatedCautela?.observacoes_devolucao || null,
              p_itens_devolvidos: itensDevolvidosPayload
            });

            if (rpcErr) {
              // Verificação explícita de Idempotência para Devolução:
              try {
                const { data: cautelaDb } = await supabase
                  .from('cautelas')
                  .select('status_cautela')
                  .eq('id_cautela', cautId)
                  .maybeSingle();

                const statusAlvoEsperado = todosDevolvidos ? 'devolvida' : (prorrogar ? 'prorrogada' : 'ativa');
                const statusConfere = cautelaDb && (cautelaDb.status_cautela === statusAlvoEsperado || cautelaDb.status_cautela === 'devolvida');

                if (statusConfere) {
                  const itemIdsParaVerificar = itensDevolvidosPayload
                    .filter((i: any) => i.estado_devolucao)
                    .map((i: any) => i.id_cautela_item);

                  if (itemIdsParaVerificar.length > 0) {
                    const { data: itensDb } = await supabase
                      .from('cautela_itens')
                      .select('id_cautela_item, estado_devolucao')
                      .in('id_cautela_item', itemIdsParaVerificar);

                    const todosItensProcessados = itemIdsParaVerificar.every((id: string) =>
                      itensDb?.some(dbItem => dbItem.id_cautela_item === id && dbItem.estado_devolucao !== null)
                    );

                    if (todosItensProcessados) {
                      console.warn(`SGBD Sync: Devolução da cautela ${cautId} e todos os itens já constam gravados no banco. Marcando como sincronizada (Idempotência).`);
                      success = true;
                    } else {
                      throw rpcErr;
                    }
                  } else {
                    success = true;
                  }
                } else {
                  throw rpcErr;
                }
              } catch (checkErr) {
                throw rpcErr;
              }
            } else {
              success = true;
            }
          }
          else if (item.operacao === 'SALVAR_OCORRENCIA') {
            const { novaOco } = payload;
            const { error: errOco } = await supabase.from('ocorrencias').insert(novaOco);
            // 23505 = o ID (gerado no app) já está no banco: o envio anterior chegou e só a resposta se perdeu
            if (errOco && errOco.code !== '23505') throw errOco;
            success = true;
          }
          else if (item.operacao === 'CADASTRAR_SENHA') {
            const { matricula, hashed } = payload;
            const { error } = await supabase.from('usuarios').update({ senha_hash: hashed }).eq('matricula', matricula);
            if (error) throw error;
            success = true;
          }
          else if (item.operacao === 'CADASTRAR_POLICIAL') {
            const { userToInsert, rawSenha } = payload;
            const { error: errInsert } = await supabase.from('usuarios').upsert({
              ...userToInsert,
              deletado_em: null
            });
            if (errInsert) throw errInsert;
            
            if (userToInsert.perfil === 'armeiro_gestor' && rawSenha) {
              try {
                await supabase.functions.invoke('criar-armeiro-auth', {
                  body: { 
                    matricula: userToInsert.matricula.trim().toUpperCase(), 
                    senha: rawSenha
                  }
                });
              } catch (funcErr) {
                console.warn('SGBD Sync: Erro ao criar armeiro no Auth durante a sincronização:', funcErr);
              }
            }
            success = true;
          }
          else if (item.operacao === 'SALVAR_LOG_AUDITORIA') {
            const { logToInsert } = payload;
            const { error: errLog } = await supabase.from('auditoria_logs').insert(logToInsert);
            // 23505 = o ID (gerado no app) já está no banco: o envio anterior chegou e só a resposta se perdeu
            if (errLog && errLog.code !== '23505') throw errLog;
            if (enabledRef.current) {
              logsDaSessaoRef.current.add(logToInsert.id_log);
              setAuditoriaLogs(prev => prev.some(l => l.id_log === logToInsert.id_log)
                ? prev
                : [logToInsert, ...prev].sort((a, b) => new Date(b.data_hora).getTime() - new Date(a.data_hora).getTime()));
            }
            success = true;
          }
          
          if (success) {
            console.log(`SGBD Sync: Item ${item.id} processado com sucesso via RPC/operações atômicas. Removendo da fila...`);
            sincronizados++;
            await offlineDb.removerTransacaoFila(item.id);
            setSyncQueueErrors(prev => {
              const copy = { ...prev };
              delete copy[item.id];
              return copy;
            });
          }
        } catch (opError: any) {
          if (ehErroDeRede(opError)) {
            // Queda de internet não é culpa do item: não gasta tentativa e para o ciclo,
            // para manter a ordem (a devolução não pode chegar antes da cautela dela).
            console.warn(`SGBD Sync: Falha de rede no item ${item.id}. Ciclo interrompido; nova tentativa automática em instantes.`);
            break;
          }
          const errMsg = opError?.message || String(opError);
          console.error(`SGBD Sync: Erro ao sincronizar item ${item.id} (incrementando contagem de erro):`, opError);
          await offlineDb.incrementarTentativaFila(item.id, errMsg);
          setSyncQueueErrors(prev => ({
            ...prev,
            [item.id]: errMsg
          }));
        }
      }
      
      console.log('SGBD Sync: Ciclo da fila concluído.');
      await carregarFilaSincronizacao();
      // Só baixa os dados de novo se algo foi enviado; se a rede caiu sem nenhum envio, não adianta tentar
      if (sincronizados > 0 && baixarDepois) fetchData(true, false, true);
    } catch (err) {
      console.error('SGBD Sync: Erro geral no sync worker:', err);
    } finally {
      isSyncingRef.current = false;
      setIsSyncing(false);
    }
  };

  // Sempre aponta para a versão mais recente da função (o temporizador abaixo não fica com dados velhos)
  const processarFilaRef = useRef(processarFilaSincronizacao);
  processarFilaRef.current = processarFilaSincronizacao;

  useEffect(() => {
    // Só envia a fila de pendências offline depois do login (C1)
    if (enabled && isOnline && offlineDb.isDbReady) {
      processarFilaSincronizacao();
    }
  }, [enabled, isOnline, offlineDb.isDbReady]);

  // Com internet oscilando o Windows continua "online" e o evento de volta nunca dispara:
  // enquanto houver item na fila, tenta de novo a cada 45 s (a trava isSyncingRef evita ciclos simultâneos).
  useEffect(() => {
    if (!enabled || !isOnline || !offlineDb.isDbReady || filaSincronizacao.length === 0) return;
    const timer = setInterval(() => { processarFilaRef.current(); }, 45000);
    return () => clearInterval(timer);
  }, [enabled, isOnline, offlineDb.isDbReady, filaSincronizacao.length]);

  // ---- BOTÃO "ATUALIZAR DADOS" (carga completa pedida pelo usuário) ----
  const atualizarDados = async (): Promise<{ success: boolean; error?: string }> => {
    if (!isOnline) return { success: false, error: 'Sem internet.' };

    try {
      // Primeiro envia o que está na fila, para nenhum lançamento sumir da tela
      if (offlineDb.isDbReady) {
        await processarFilaRef.current(false);
        const pendentes = await offlineDb.obterFilaSincronizacao();
        await carregarFilaSincronizacao();
        if (pendentes.length > 0) {
          if (isSyncingRef.current) {
            return { success: false, error: 'Um envio está em andamento. Aguarde alguns segundos e tente de novo.' };
          }
          if (pendentes.some((i: any) => (i.tentativas || 0) >= 3)) {
            return { success: false, error: 'Há lançamento travado na fila de envio (veja a fila na tela do banco de dados). Dados não atualizados.' };
          }
          return { success: false, error: 'Há lançamentos aguardando envio. Dados não atualizados.' };
        }
      }

      const resultado = await fetchData(true);
      if (resultado.status === 'ocupado') {
        return { success: false, error: 'Já há uma atualização em andamento. Aguarde.' };
      }
      if (resultado.status === 'erro') return { success: false, error: resultado.erro };
      // Só mostra "Atualizado às" depois que o histórico também chegou
      if (ultimaCargaLogsRef.current && !(await ultimaCargaLogsRef.current)) {
        return { success: false, error: 'Dados atualizados, mas o histórico de logs falhou. Tente de novo.' };
      }
      return { success: true };
    } catch (err: any) {
      console.error('Erro ao atualizar dados:', err);
      return { success: false, error: err?.message || 'Falha ao atualizar.' };
    }
  };

  // ---- ISOLAMENTO DE DADOS MULTI-QUARTEL NO FRONTEND (DUPLA CAMADA) ----
  // Se o quartelId estiver ativo, limitamos os dados apenas ao quartel do armeiro/painel selecionado.
  // Admins sem quartel ativo selecionado (painel administrativo global) continuam vendo tudo.
  const isUserAdmin = activeArmeiroMatricula?.trim().toUpperCase() === 'ADMIN';

  // Exibição completa de dados no Painel do Armeiro (sem ocultar cautelas por divergência de id_quartel)
  const usuariosExibidos = usuarios;
  const materiaisExibidos = materiais;
  const cautelasExibidas = cautelas;
  const cautelaItensExibidos = cautelaItens;
  const ocorrenciasExibidas = ocorrencias;
  const armasParticularesExibidas = armasParticulares;
  const pendenciasServicoExibidas = pendenciasServico;
  const auditoriaLogsExibidos = auditoriaLogs;

  const exportarDadosCompletos = async () => {
    const [
      quarteisData,
      usuariosData,
      categoriasData,
      modelosArmasData,
      materiaisData,
      cautelasData,
      cautelaItensData,
      armasParticularesData,
      pendenciasServicoData,
      ocorrenciasData,
      auditoriaLogsData
    ] = await Promise.all([
      fetchAllPaginated<Quartel>((from, to) => supabase.from('quarteis').select('*').is('deletado_em', null).order('id', { ascending: true }).range(from, to)),
      fetchAllPaginated<Usuario>((from, to) => supabase.from('usuarios').select('*').is('deletado_em', null).order('matricula', { ascending: true }).range(from, to)),
      fetchAllPaginated<Categoria>((from, to) => supabase.from('categorias').select('*').order('id_categoria', { ascending: true }).range(from, to)),
      fetchAllPaginated<any>((from, to) => supabase.from('modelos_armas').select('*').order('modelo', { ascending: true }).range(from, to)),
      fetchAllPaginated<Material>((from, to) => supabase.from('materiais').select('*').is('deletado_em', null).order('id_material', { ascending: true }).range(from, to)),
      fetchAllPaginated<Cautela>((from, to) => supabase.from('cautelas').select('*').is('deletado_em', null).order('id_cautela', { ascending: true }).range(from, to)),
      fetchAllPaginated<CautelaItem>((from, to) => supabase.from('cautela_itens').select('*').is('deletado_em', null).order('id_cautela_item', { ascending: true }).range(from, to)),
      fetchAllPaginated<ArmaParticular>((from, to) => supabase.from('armas_particulares').select('*').is('deletado_em', null).order('data_deposito', { ascending: false }).order('id_particular', { ascending: true }).range(from, to)),
      fetchAllPaginated<PendenciaServico>((from, to) => supabase.from('pendencias_servico').select('*').is('deletado_em', null).order('data_criacao', { ascending: false }).order('id_pendencia', { ascending: true }).range(from, to)),
      fetchAllPaginated<OcorrenciaRelatorio>((from, to) => supabase.from('ocorrencias').select('*').is('deletado_em', null).order('data_hora', { ascending: false }).order('id_ocorrencia', { ascending: true }).range(from, to)),
      fetchAllPaginated<AuditoriaLog>((from, to) => supabase.from('auditoria_logs').select('*').order('data_hora', { ascending: false }).order('id_log', { ascending: true }).range(from, to))
    ]);

    return {
      quarteis: quarteisData || [],
      usuarios: usuariosData || [],
      categorias: categoriasData || [],
      modelos_armas: modelosArmasData || [],
      materiais: materiaisData || [],
      cautelas: cautelasData || [],
      cautela_itens: cautelaItensData || [],
      armas_particulares: armasParticularesData || [],
      pendencias_servico: pendenciasServicoData || [],
      ocorrencias: ocorrenciasData || [],
      auditoria_logs: auditoriaLogsData || [],
    };
  };

  return {
    usuarios: usuariosExibidos,
    setUsuarios,
    materiais: materiaisExibidos,
    setMateriais,
    categorias,
    setCategorias,
    cautelas: cautelasExibidas,
    setCautelas,
    cautelaItens: cautelaItensExibidos,
    setCautelaItens,
    auditoriaLogs: auditoriaLogsExibidos,
    setAuditoriaLogs,
    logsStatus,
    recarregarLogs: carregarLogs,
    ocorrencias: ocorrenciasExibidas,
    setOcorrencias,
    modelosArmas,
    adicionarModeloArma,
    resetDatabase,
    importarBackupDatabase,
    exportarDadosCompletos,
    registrarLogAuditoria,
    cadastrarSenha,
    cadastrarPolicial,
    ativarAcessoArmeiro,
    editarPolicial,
    excluirUsuario,
    excluirPolicialTotal,
    excluirMaterialTotal,
    excluirCautelaTotal,
    salvarOcorrencia,
    zerarSenha,
    updatePorte,
    adicionarMaterial,
    updateMaterialStatus,
    confirmarRetirada,
    confirmarEntrada,
    processEfetivarCautela,
    processDevolucao,
    processTransferirCautela,
    adicionarCategoria,
    alterarSenhaArmeiro,
    armasParticulares: armasParticularesExibidas,
    adicionarArmaParticular,
    devolverArmasParticulares,
    pendenciasServico: pendenciasServicoExibidas,
    adicionarPendencia,
    resolverPendencia,
    // Multi-quartel
    quarteis,
    fetchQuarteis,
    criarQuartel,
    toggleQuartelAtivo,
    // Enquanto a primeira carga depois do login não termina, conta como "carregando"
    isLoading: isLoading || (enabled && !dadosCarregados),
    dbError,
    offlineDbError: offlineDb.dbError,
    obterUsuariosLocal: offlineDb.obterUsuariosLocal,
    isOnline,
    isSyncing,
    filaSincronizacao,
    removerItemFilaSincronizacao,
    retentarItemFilaSincronizacao,
    forcarSincronizacao: () => processarFilaSincronizacao(),
    atualizarDados,
    limparFilaSincronizacao,
    syncQueueErrors
  };
}

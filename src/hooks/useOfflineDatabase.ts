import { useState, useEffect } from 'react';
import { Usuario, Material, Cautela, CautelaItem, OcorrenciaRelatorio, AuditoriaLog } from '../types';

const isTauri = typeof window !== 'undefined' && (window as any).__TAURI_INTERNALS__ !== undefined;

export function useOfflineDatabase() {
  const [dbInstance, setDbInstance] = useState<any>(null);
  const [isDbReady, setIsDbReady] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);

  // Inicializar o banco SQLite local do Tauri (ou fallback em navegador)
  useEffect(() => {
    if (!isTauri) {
      console.log('SGBD Offline: Executando fora do Tauri. Modo de simulação ativado.');
      setIsDbReady(true);
      return;
    }

    let activeDb: any = null;

    async function initDb() {
      try {
        setDbError(null);
        // Importação dinâmica para evitar quebras em navegadores fora do Tauri
        const Database = (await import('@tauri-apps/plugin-sql')).default;
        console.log('SGBD Offline: Inicializando SQLite local (reserva_local.db)...');
        
        const db = await Database.load('sqlite:reserva_local.db');
        activeDb = db;
        setDbInstance(db);

        // Criar tabelas necessárias para o cache local e fila de contingência
        await db.execute(`
          CREATE TABLE IF NOT EXISTS usuarios (
            matricula TEXT PRIMARY KEY,
            nome TEXT,
            nome_de_guerra TEXT,
            perfil TEXT,
            posto_graduacao TEXT,
            situacao_cautela TEXT,
            data_ultimo_teste_psicologico TEXT,
            senha_hash TEXT,
            id_quartel TEXT,
            tentativas_login INTEGER DEFAULT 0,
            bloqueado_ate TEXT DEFAULT NULL,
            assinatura_foto TEXT DEFAULT NULL
          );
        `);

        // Executar migrações caso as novas colunas ainda não existam no SQLite local
        try {
          await db.execute('ALTER TABLE usuarios ADD COLUMN tentativas_login INTEGER DEFAULT 0;');
          console.log('SGBD Offline: Coluna tentativas_login adicionada à tabela usuarios.');
        } catch (_) {
          // A coluna já existe ou tabela não foi alterada
        }

        try {
          await db.execute('ALTER TABLE usuarios ADD COLUMN bloqueado_ate TEXT DEFAULT NULL;');
          console.log('SGBD Offline: Coluna bloqueado_ate adicionada à tabela usuarios.');
        } catch (_) {
          // A coluna já existe ou tabela não foi alterada
        }

        try {
          await db.execute('ALTER TABLE usuarios ADD COLUMN assinatura_foto TEXT DEFAULT NULL;');
          console.log('SGBD Offline: Coluna assinatura_foto adicionada à tabela usuarios.');
        } catch (_) {
          // A coluna já existe ou tabela não foi alterada
        }

        try {
          await db.execute('ALTER TABLE usuarios ADD COLUMN nome_usuario TEXT DEFAULT NULL;');
          console.log('SGBD Offline: Coluna nome_usuario adicionada à tabela usuarios.');
        } catch (_) {
          // A coluna já existe ou tabela não foi alterada
        }

        try {
          await db.execute('ALTER TABLE materiais ADD COLUMN data_validade TEXT;');
          console.log('SGBD Offline: Coluna data_validade adicionada à tabela materiais.');
        } catch (_) {
          // A coluna já existe ou tabela não foi alterada
        }

        try {
          await db.execute('ALTER TABLE materiais ADD COLUMN individualizar_por_unidade INTEGER DEFAULT 0;');
          console.log('SGBD Offline: Coluna individualizar_por_unidade adicionada à tabela materiais.');
        } catch (_) {
          // A coluna já existe ou tabela não foi alterada
        }

        try {
          await db.execute('ALTER TABLE materiais ADD COLUMN quantidade_carregadores INTEGER;');
          console.log('SGBD Offline: Coluna quantidade_carregadores adicionada à tabela materiais.');
        } catch (_) {
          // A coluna já existe ou tabela não foi alterada
        }

        await db.execute(`
          CREATE TABLE IF NOT EXISTS materiais (
            id_material TEXT PRIMARY KEY,
            id_categoria TEXT,
            modelo TEXT,
            fabricante TEXT,
            calibre TEXT,
            status_atual TEXT,
            quantidade INTEGER,
            controle_quantidade INTEGER,
            id_quartel TEXT,
            data_validade TEXT,
            individualizar_por_unidade INTEGER DEFAULT 0,
            quantidade_carregadores INTEGER
          );
        `);

        // Migrações condicionais na tabela cautelas
        try { await db.execute('ALTER TABLE cautelas ADD COLUMN is_emergencial INTEGER DEFAULT 0;'); } catch (_) {}
        try { await db.execute('ALTER TABLE cautelas ADD COLUMN motivo_emergencial TEXT DEFAULT NULL;'); } catch (_) {}
        try { await db.execute('ALTER TABLE cautelas ADD COLUMN data_devolucao_efetiva TEXT DEFAULT NULL;'); } catch (_) {}
        try { await db.execute('ALTER TABLE cautelas ADD COLUMN matricula_armeiro_devolucao TEXT DEFAULT NULL;'); } catch (_) {}
        try { await db.execute('ALTER TABLE cautelas ADD COLUMN observacoes_devolucao TEXT DEFAULT NULL;'); } catch (_) {}
        try { await db.execute('ALTER TABLE cautelas ADD COLUMN prorrogada INTEGER DEFAULT 0;'); } catch (_) {}
        try { await db.execute('ALTER TABLE cautelas ADD COLUMN data_prorrogacao TEXT DEFAULT NULL;'); } catch (_) {}
        try { await db.execute('ALTER TABLE cautelas ADD COLUMN matricula_armeiro_prorrogacao TEXT DEFAULT NULL;'); } catch (_) {}
        try { await db.execute('ALTER TABLE cautelas ADD COLUMN transferida_de TEXT DEFAULT NULL;'); } catch (_) {}
        try { await db.execute('ALTER TABLE cautelas ADD COLUMN data_transferencia TEXT DEFAULT NULL;'); } catch (_) {}

        await db.execute(`
          CREATE TABLE IF NOT EXISTS cautelas (
            id_cautela TEXT PRIMARY KEY,
            matricula_policial TEXT,
            matricula_armeiro_retirada TEXT,
            data_retirada TEXT,
            previsao_devolucao TEXT,
            data_devolucao_efetiva TEXT,
            matricula_armeiro_devolucao TEXT,
            status_cautela TEXT,
            observacoes_retirada TEXT,
            observacoes_devolucao TEXT,
            prorrogada INTEGER DEFAULT 0,
            data_prorrogacao TEXT,
            matricula_armeiro_prorrogacao TEXT,
            id_quartel TEXT,
            is_emergencial INTEGER DEFAULT 0,
            motivo_emergencial TEXT,
            transferida_de TEXT,
            data_transferencia TEXT
          );
        `);

        await db.execute(`
          CREATE TABLE IF NOT EXISTS fila_sincronizacao (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            operacao TEXT NOT NULL,
            payload TEXT NOT NULL,
            tentativas INTEGER DEFAULT 0,
            ultimo_erro TEXT DEFAULT NULL
          );
        `);

        try { await db.execute('ALTER TABLE fila_sincronizacao ADD COLUMN tentativas INTEGER DEFAULT 0;'); } catch (_) {}
        try { await db.execute('ALTER TABLE fila_sincronizacao ADD COLUMN ultimo_erro TEXT DEFAULT NULL;'); } catch (_) {}

        try {
          await db.execute('ALTER TABLE cautela_itens ADD COLUMN criado_em TEXT DEFAULT NULL;');
          console.log('SGBD Offline: Coluna criado_em adicionada à tabela cautela_itens.');
        } catch (_) {
          // A coluna já existe ou tabela não foi alterada
        }

        await db.execute(`
          CREATE TABLE IF NOT EXISTS cautela_itens (
            id_cautela_item TEXT PRIMARY KEY,
            id_cautela TEXT,
            id_material TEXT,
            quantidade INTEGER,
            estado_entrega TEXT,
            estado_devolucao TEXT,
            consumido INTEGER,
            quantidade_carregadores INTEGER,
            id_quartel TEXT,
            criado_em TEXT
          );
        `);

        console.log('SGBD Offline: Banco de dados SQLite local inicializado com sucesso.');
        setIsDbReady(true);
      } catch (err: any) {
        console.error('SGBD Offline: Erro ao inicializar SQLite local:', err);
        setDbError(err?.message || String(err));
      }
    }

    initDb();
  }, []);

  // ---- MÉTODOS DE ESCRITA / CACHE LOCAL ----

  // manterPin: informar quando a lista vem do servidor. Aí o servidor vale (PIN vazio apaga o daqui),
  // menos para as matrículas informadas (PIN criado sem internet, ainda na fila).
  // Sem manterPin (lista vinda da memória), o PIN guardado é sempre preservado.
  const salvarUsuariosLocal = async (usuariosList: Usuario[], manterPin?: Set<string>) => {
    if (!isDbReady) return;
    if (!isTauri) {
      const prevRaw = localStorage.getItem('offline_cache_usuarios');
      const prevList: Usuario[] = prevRaw ? JSON.parse(prevRaw) : [];
      const prevMap = new Map(prevList.map(u => [u.matricula, u.senha_hash]));
      const merged = usuariosList.map(u => ({
        ...u,
        senha_hash: (u.senha_hash && u.senha_hash !== '') ? u.senha_hash : ((!manterPin || manterPin.has(u.matricula)) && prevMap.get(u.matricula)) || ''
      }));
      localStorage.setItem('offline_cache_usuarios', JSON.stringify(merged));
      return;
    }

    try {
      if (usuariosList.length > 0) {
        // 1. Reconciliação por diferença: remove do SQLite apenas quem foi desativado/excluído no servidor
        const allMatriculas = usuariosList.map(u => u.matricula);
        const localUsers: Array<{ matricula: string }> = await dbInstance.select('SELECT matricula FROM usuarios');
        const activeSet = new Set(allMatriculas);
        const matriculasParaRemover = localUsers
          .map(u => u.matricula)
          .filter(m => !activeSet.has(m));

        const CHUNK_SIZE = 500;
        for (let i = 0; i < matriculasParaRemover.length; i += CHUNK_SIZE) {
          const chunk = matriculasParaRemover.slice(i, i + CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(',');
          await dbInstance.execute(`DELETE FROM usuarios WHERE matricula IN (${placeholders})`, chunk);
        }

        // 2. Upsert preservando a senha de quem já existe localmente
        for (const u of usuariosList) {
          await dbInstance.execute(
            `INSERT INTO usuarios 
            (matricula, nome, nome_de_guerra, perfil, posto_graduacao, situacao_cautela, data_ultimo_teste_psicologico, senha_hash, id_quartel, tentativas_login, bloqueado_ate, assinatura_foto) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(matricula) DO UPDATE SET
              nome = excluded.nome,
              nome_de_guerra = excluded.nome_de_guerra,
              perfil = excluded.perfil,
              posto_graduacao = excluded.posto_graduacao,
              situacao_cautela = excluded.situacao_cautela,
              data_ultimo_teste_psicologico = excluded.data_ultimo_teste_psicologico,
              senha_hash = CASE 
                WHEN excluded.senha_hash IS NOT NULL AND excluded.senha_hash <> '' THEN excluded.senha_hash 
                WHEN ? = 1 THEN usuarios.senha_hash 
                ELSE '' 
              END,
              id_quartel = excluded.id_quartel,
              tentativas_login = excluded.tentativas_login,
              bloqueado_ate = excluded.bloqueado_ate,
              assinatura_foto = COALESCE(excluded.assinatura_foto, usuarios.assinatura_foto)`,
            [
              u.matricula !== undefined ? u.matricula : null,
              u.nome !== undefined ? u.nome : null,
              u.nome_de_guerra !== undefined && u.nome_de_guerra !== null ? u.nome_de_guerra : null,
              u.perfil !== undefined ? u.perfil : null,
              u.posto_graduacao !== undefined ? u.posto_graduacao : null,
              u.situacao_cautela !== undefined ? u.situacao_cautela : null,
              u.data_ultimo_teste_psicologico !== undefined && u.data_ultimo_teste_psicologico !== null ? u.data_ultimo_teste_psicologico : null,
              u.senha_hash !== undefined ? u.senha_hash : null,
              u.id_quartel !== undefined && u.id_quartel !== null ? u.id_quartel : null,
              u.tentativas_login !== undefined && u.tentativas_login !== null ? u.tentativas_login : 0,
              u.bloqueado_ate !== undefined && u.bloqueado_ate !== null ? u.bloqueado_ate : null,
              u.assinatura_foto !== undefined && u.assinatura_foto !== null ? u.assinatura_foto : null,
              !manterPin || manterPin.has(u.matricula) ? 1 : 0
            ]
          );
        }
        console.log(`SGBD Offline: Reconciliação concluída para ${usuariosList.length} policiais com senhas preservadas.`);
      }
    } catch (err) {
      console.error('SGBD Offline: Erro ao salvar policiais localmente:', err);
    }
  };

  const salvarMateriaisLocal = async (materiaisList: Material[]) => {
    if (!isDbReady) return;
    if (!isTauri) {
      localStorage.setItem('offline_cache_materiais', JSON.stringify(materiaisList));
      return;
    }

    try {
      await dbInstance.execute('DELETE FROM materiais');
      for (const m of materiaisList) {
        await dbInstance.execute(
          `INSERT OR REPLACE INTO materiais 
          (id_material, id_categoria, modelo, fabricante, calibre, status_atual, quantidade, controle_quantidade, id_quartel, data_validade, individualizar_por_unidade, quantidade_carregadores)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            m.id_material !== undefined ? m.id_material : null,
            m.id_categoria !== undefined ? m.id_categoria : null,
            m.modelo !== undefined ? m.modelo : null,
            m.fabricante !== undefined && m.fabricante !== null ? m.fabricante : null,
            m.calibre !== undefined && m.calibre !== null ? m.calibre : null,
            m.status_atual !== undefined ? m.status_atual : null,
            m.quantidade !== undefined && m.quantidade !== null ? m.quantidade : 0,
            m.controle_quantidade ? 1 : 0,
            m.id_quartel !== undefined && m.id_quartel !== null ? m.id_quartel : null,
            m.data_validade !== undefined && m.data_validade !== null ? m.data_validade : null,
            m.individualizar_por_unidade ? 1 : 0,
            m.quantidade_carregadores !== undefined && m.quantidade_carregadores !== null ? m.quantidade_carregadores : null
          ]
        );
      }
      console.log(`SGBD Offline: ${materiaisList.length} materiais salvos no cache SQLite.`);
    } catch (err) {
      console.error('SGBD Offline: Erro ao salvar materiais localmente:', err);
    }
  };

  const salvarCautelasLocal = async (cautelasList: Cautela[]) => {
    if (!isDbReady) return;
    if (!isTauri) {
      localStorage.setItem('offline_cache_cautelas', JSON.stringify(cautelasList));
      return;
    }

    try {
      await dbInstance.execute('DELETE FROM cautelas');
      for (const c of cautelasList) {
        await dbInstance.execute(
          `INSERT OR REPLACE INTO cautelas 
          (id_cautela, matricula_policial, matricula_armeiro_retirada, data_retirada, previsao_devolucao, status_cautela, observacoes_retirada, id_quartel, transferida_de, data_transferencia)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            c.id_cautela !== undefined ? c.id_cautela : null,
            c.matricula_policial !== undefined ? c.matricula_policial : null,
            c.matricula_armeiro_retirada !== undefined && c.matricula_armeiro_retirada !== null ? c.matricula_armeiro_retirada : null,
            c.data_retirada !== undefined ? c.data_retirada : null,
            c.previsao_devolucao !== undefined && c.previsao_devolucao !== null ? c.previsao_devolucao : null,
            c.status_cautela !== undefined ? c.status_cautela : null,
            c.observacoes_retirada !== undefined && c.observacoes_retirada !== null ? c.observacoes_retirada : null,
            c.id_quartel !== undefined && c.id_quartel !== null ? c.id_quartel : null,
            c.transferida_de || null,
            c.data_transferencia || null
          ]
        );
      }
      console.log(`SGBD Offline: ${cautelasList.length} cautelas salvas no cache SQLite.`);
    } catch (err) {
      console.error('SGBD Offline: Erro ao salvar cautelas localmente:', err);
    }
  };

  const salvarCautelaItensLocal = async (itensList: CautelaItem[]) => {
    if (!isDbReady) return;
    if (!isTauri) {
      localStorage.setItem('offline_cache_cautela_itens', JSON.stringify(itensList));
      return;
    }

    try {
      await dbInstance.execute('DELETE FROM cautela_itens');
      for (const item of itensList) {
        await dbInstance.execute(
          `INSERT OR REPLACE INTO cautela_itens 
          (id_cautela_item, id_cautela, id_material, quantidade, estado_entrega, estado_devolucao, consumido, quantidade_carregadores, id_quartel, criado_em) 
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            item.id_cautela_item !== undefined ? item.id_cautela_item : null,
            item.id_cautela !== undefined ? item.id_cautela : null,
            item.id_material !== undefined ? item.id_material : null,
            item.quantidade !== undefined && item.quantidade !== null ? item.quantidade : 0,
            item.estado_entrega !== undefined && item.estado_entrega !== null ? item.estado_entrega : null,
            item.estado_devolucao !== undefined && item.estado_devolucao !== null ? item.estado_devolucao : null,
            item.consumido ? 1 : 0,
            item.quantidade_carregadores !== undefined && item.quantidade_carregadores !== null ? item.quantidade_carregadores : 0,
            item.id_quartel !== undefined && item.id_quartel !== null ? item.id_quartel : null,
            item.criado_em !== undefined && item.criado_em !== null ? item.criado_em : null
          ]
        );
      }
      console.log(`SGBD Offline: ${itensList.length} itens de cautela salvos no cache SQLite.`);
    } catch (err) {
      console.error('SGBD Offline: Erro ao salvar itens de cautela localmente:', err);
    }
  };

  // ---- MÉTODOS DE ESCRITA INCREMENTAL (< 10ms) ----

  const adicionarCautelaLocal = async (cautela: Cautela, itens: CautelaItem[]) => {
    if (!isDbReady) return;
    if (!isTauri) {
      try {
        const rawC = localStorage.getItem('offline_cache_cautelas');
        const prevC = rawC ? JSON.parse(rawC) : [];
        localStorage.setItem('offline_cache_cautelas', JSON.stringify([cautela, ...prevC.filter((c: any) => c.id_cautela !== cautela.id_cautela)]));

        const rawI = localStorage.getItem('offline_cache_cautela_itens');
        const prevI = rawI ? JSON.parse(rawI) : [];
        const itemIds = new Set(itens.map(i => i.id_cautela_item));
        localStorage.setItem('offline_cache_cautela_itens', JSON.stringify([...prevI.filter((i: any) => !itemIds.has(i.id_cautela_item)), ...itens]));
      } catch (err) {
        console.warn('SGBD Offline: Aviso ao atualizar cache web local:', err);
      }
      return;
    }

    try {
      await dbInstance.execute(
        `INSERT OR REPLACE INTO cautelas 
        (id_cautela, matricula_policial, matricula_armeiro_retirada, data_retirada, previsao_devolucao, status_cautela, observacoes_retirada, id_quartel, is_emergencial, motivo_emergencial, transferida_de, data_transferencia)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          cautela.id_cautela || null,
          cautela.matricula_policial || null,
          cautela.matricula_armeiro_retirada || null,
          cautela.data_retirada || null,
          cautela.previsao_devolucao || null,
          cautela.status_cautela || null,
          cautela.observacoes_retirada || null,
          cautela.id_quartel || null,
          cautela.is_emergencial ? 1 : 0,
          cautela.motivo_emergencial || null,
          cautela.transferida_de || null,
          cautela.data_transferencia || null
        ]
      );

      for (const item of itens) {
        await dbInstance.execute(
          `INSERT OR REPLACE INTO cautela_itens 
          (id_cautela_item, id_cautela, id_material, quantidade, estado_entrega, estado_devolucao, consumido, quantidade_carregadores, id_quartel, criado_em) 
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            item.id_cautela_item || null,
            item.id_cautela || null,
            item.id_material || null,
            item.quantidade || 0,
            item.estado_entrega || null,
            item.estado_devolucao || null,
            item.consumido ? 1 : 0,
            item.quantidade_carregadores || 0,
            item.id_quartel || null,
            item.criado_em || null
          ]
        );
      }
      console.log(`SGBD Offline: Cautela ${cautela.id_cautela} gravada de forma incremental no SQLite local.`);
    } catch (err) {
      console.error('SGBD Offline: Erro defensivo ao adicionar cautela localmente (não-bloqueante):', err);
    }
  };

  const atualizarUsuarioLocal = async (u: Usuario) => {
    if (!isDbReady) return;
    if (!isTauri) return;
    try {
      await dbInstance.execute(
        `INSERT OR REPLACE INTO usuarios 
        (matricula, nome, nome_de_guerra, perfil, posto_graduacao, situacao_cautela, data_ultimo_teste_psicologico, senha_hash, id_quartel, tentativas_login, bloqueado_ate, assinatura_foto) 
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          u.matricula || null,
          u.nome || null,
          u.nome_de_guerra || null,
          u.perfil || null,
          u.posto_graduacao || null,
          u.situacao_cautela || null,
          u.data_ultimo_teste_psicologico || null,
          u.senha_hash || null,
          u.id_quartel || null,
          u.tentativas_login || 0,
          u.bloqueado_ate || null,
          u.assinatura_foto || null
        ]
      );
    } catch (err) {
      console.error('SGBD Offline: Erro ao atualizar usuário localmente:', err);
    }
  };

  // Apaga o PIN guardado neste computador de UMA matrícula (depois de zerar a senha no banco).
  // salvarUsuariosLocal preserva o PIN antigo quando o servidor manda vazio, por isso é preciso limpar aqui.
  const limparSenhaLocal = async (matricula: string) => {
    if (!isTauri) {
      const raw = localStorage.getItem('offline_cache_usuarios');
      const lista: Usuario[] = raw ? JSON.parse(raw) : [];
      localStorage.setItem('offline_cache_usuarios', JSON.stringify(
        lista.map(u => (u.matricula === matricula ? { ...u, senha_hash: '', tentativas_login: 0, bloqueado_ate: null } : u))
      ));
      return;
    }
    if (!isDbReady) throw new Error('Banco local ainda não está pronto.');
    await dbInstance.execute(
      `UPDATE usuarios SET senha_hash = '', tentativas_login = 0, bloqueado_ate = NULL WHERE matricula = ?`,
      [matricula]
    );
  };

  const atualizarMaterialLocal = async (m: Material) => {
    if (!isDbReady) return;
    if (!isTauri) return;
    try {
      await dbInstance.execute(
        `INSERT OR REPLACE INTO materiais 
        (id_material, id_categoria, modelo, fabricante, calibre, status_atual, quantidade, controle_quantidade, id_quartel, data_validade, individualizar_por_unidade, quantidade_carregadores)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          m.id_material || null,
          m.id_categoria || null,
          m.modelo || null,
          m.fabricante || null,
          m.calibre || null,
          m.status_atual || null,
          m.quantidade || 0,
          m.controle_quantidade ? 1 : 0,
          m.id_quartel || null,
          m.data_validade || null,
          m.individualizar_por_unidade ? 1 : 0,
          m.quantidade_carregadores ?? null
        ]
      );
    } catch (err) {
      console.error('SGBD Offline: Erro ao atualizar material localmente:', err);
    }
  };

  // ---- MÉTODOS DE LEITURA LOCAL (QUANDO OFFLINE) ----

  const obterUsuariosLocal = async (): Promise<Usuario[]> => {
    if (!isDbReady) return [];
    if (!isTauri) {
      const raw = localStorage.getItem('offline_cache_usuarios');
      return raw ? JSON.parse(raw) : [];
    }

    try {
      const rows = await dbInstance.select('SELECT * FROM usuarios');
      return rows.map((r: any) => ({
        matricula: r.matricula,
        nome: r.nome,
        nome_de_guerra: r.nome_de_guerra,
        perfil: r.perfil,
        posto_graduacao: r.posto_graduacao,
        situacao_cautela: r.situacao_cautela,
        data_ultimo_teste_psicologico: r.data_ultimo_teste_psicologico,
        senha_hash: r.senha_hash,
        id_quartel: r.id_quartel,
        tentativas_login: r.tentativas_login !== undefined ? r.tentativas_login : 0,
        bloqueado_ate: r.bloqueado_ate || null,
        assinatura_foto: r.assinatura_foto || null
      }));
    } catch (err) {
      console.error('SGBD Offline: Erro ao ler policiais do SQLite:', err);
      return [];
    }
  };

  const obterMateriaisLocal = async (): Promise<Material[]> => {
    if (!isDbReady) return [];
    if (!isTauri) {
      const raw = localStorage.getItem('offline_cache_materiais');
      return raw ? JSON.parse(raw) : [];
    }

    try {
      const rows = await dbInstance.select('SELECT * FROM materiais');
      return rows.map((r: any) => ({
        id_material: r.id_material,
        id_categoria: r.id_categoria,
        modelo: r.modelo,
        fabricante: r.fabricante,
        calibre: r.calibre,
        status_atual: r.status_atual,
        quantidade: r.quantidade,
        controle_quantidade: r.controle_quantidade === 1,
        id_quartel: r.id_quartel,
        data_validade: r.data_validade,
        individualizar_por_unidade: r.individualizar_por_unidade === 1,
        quantidade_carregadores: r.quantidade_carregadores ?? undefined
      }));
    } catch (err) {
      console.error('SGBD Offline: Erro ao ler materiais do SQLite:', err);
      return [];
    }
  };

  const obterCautelasLocal = async (): Promise<Cautela[]> => {
    if (!isDbReady) return [];
    if (!isTauri) {
      const raw = localStorage.getItem('offline_cache_cautelas');
      return raw ? JSON.parse(raw) : [];
    }

    try {
      const rows = await dbInstance.select('SELECT * FROM cautelas');
      return rows.map((r: any) => ({
        id_cautela: r.id_cautela,
        matricula_policial: r.matricula_policial,
        matricula_armeiro_retirada: r.matricula_armeiro_retirada,
        data_retirada: r.data_retirada,
        previsao_devolucao: r.previsao_devolucao,
        status_cautela: r.status_cautela,
        observacoes_retirada: r.observacoes_retirada,
        id_quartel: r.id_quartel
      }));
    } catch (err) {
      console.error('SGBD Offline: Erro ao ler cautelas do SQLite:', err);
      return [];
    }
  };

  const obterCautelaItensLocal = async (): Promise<CautelaItem[]> => {
    if (!isDbReady) return [];
    if (!isTauri) {
      const raw = localStorage.getItem('offline_cache_cautela_itens');
      return raw ? JSON.parse(raw) : [];
    }

    try {
      const rows = await dbInstance.select('SELECT * FROM cautela_itens');
      return rows.map((r: any) => ({
        id_cautela_item: r.id_cautela_item,
        id_cautela: r.id_cautela,
        id_material: r.id_material,
        quantidade: r.quantidade,
        estado_entrega: r.estado_entrega,
        estado_devolucao: r.estado_devolucao || undefined,
        consumido: r.consumido === 1,
        quantidade_carregadores: r.quantidade_carregadores,
        id_quartel: r.id_quartel || undefined,
        criado_em: r.criado_em || undefined
      }));
    } catch (err) {
      console.error('SGBD Offline: Erro ao ler itens de cautela do SQLite:', err);
      return [];
    }
  };

  // ---- GESTÃO DE TRANSACÕES OFFLINE (FILA DE SINCRONIZAÇÃO) ----

  const enfileirarTransacaoOffline = async (operacao: string, payload: any) => {
    if (!isDbReady) return;
    const nowStr = new Date().toISOString();
    const payloadStr = JSON.stringify(payload);

    if (!isTauri) {
      const raw = localStorage.getItem('offline_fila_sincronizacao');
      const fila = raw ? JSON.parse(raw) : [];
      fila.push({ id: Date.now(), timestamp: nowStr, operacao, payload: payloadStr });
      localStorage.setItem('offline_fila_sincronizacao', JSON.stringify(fila));
      console.log(`SGBD Offline: Transação enfileirada no localStorage: ${operacao}`);
      return;
    }

    try {
      await dbInstance.execute(
        'INSERT INTO fila_sincronizacao (timestamp, operacao, payload) VALUES (?, ?, ?)',
        [nowStr, operacao, payloadStr]
      );
      console.log(`SGBD Offline: Transação enfileirada no SQLite: ${operacao}`);
    } catch (err) {
      console.error('SGBD Offline: Erro ao enfileirar transação local:', err);
    }
  };

  const obterFilaSincronizacao = async (): Promise<Array<{ id: number; timestamp: string; operacao: string; payload: string; tentativas?: number; ultimo_erro?: string }>> => {
    if (!isDbReady) return [];
    if (!isTauri) {
      const raw = localStorage.getItem('offline_fila_sincronizacao');
      return raw ? JSON.parse(raw) : [];
    }

    try {
      return await dbInstance.select('SELECT * FROM fila_sincronizacao ORDER BY id ASC');
    } catch (err) {
      console.error('SGBD Offline: Erro ao ler fila de sincronização:', err);
      return [];
    }
  };

  const incrementarTentativaFila = async (id: number, erroMsg: string) => {
    if (!isDbReady) return;
    if (!isTauri) {
      const raw = localStorage.getItem('offline_fila_sincronizacao');
      if (raw) {
        const fila = JSON.parse(raw);
        const novaFila = fila.map((item: any) => {
          if (item.id === id) {
            return {
              ...item,
              tentativas: (item.tentativas || 0) + 1,
              ultimo_erro: erroMsg
            };
          }
          return item;
        });
        localStorage.setItem('offline_fila_sincronizacao', JSON.stringify(novaFila));
      }
      return;
    }

    try {
      await dbInstance.execute(
        'UPDATE fila_sincronizacao SET tentativas = COALESCE(tentativas, 0) + 1, ultimo_erro = ? WHERE id = ?',
        [erroMsg, id]
      );
    } catch (err) {
      console.error('SGBD Offline: Erro ao incrementar tentativas da transação:', err);
    }
  };

  const reiniciarTentativasFila = async (id: number) => {
    if (!isDbReady) return;
    if (!isTauri) {
      const raw = localStorage.getItem('offline_fila_sincronizacao');
      if (raw) {
        const fila = JSON.parse(raw);
        const novaFila = fila.map((item: any) => item.id === id ? { ...item, tentativas: 0, ultimo_erro: null } : item);
        localStorage.setItem('offline_fila_sincronizacao', JSON.stringify(novaFila));
      }
      return;
    }

    try {
      await dbInstance.execute('UPDATE fila_sincronizacao SET tentativas = 0, ultimo_erro = NULL WHERE id = ?', [id]);
    } catch (err) {
      console.error('SGBD Offline: Erro ao reiniciar tentativas da transação:', err);
    }
  };

  const removerTransacaoFila = async (id: number) => {
    if (!isDbReady) return;
    if (!isTauri) {
      const raw = localStorage.getItem('offline_fila_sincronizacao');
      if (raw) {
        const fila = JSON.parse(raw);
        const novaFila = fila.filter((item: any) => item.id !== id);
        localStorage.setItem('offline_fila_sincronizacao', JSON.stringify(novaFila));
      }
      return;
    }

    try {
      await dbInstance.execute('DELETE FROM fila_sincronizacao WHERE id = ?', [id]);
    } catch (err) {
      console.error('SGBD Offline: Erro ao remover transação da fila:', err);
    }
  };

  const limparFilaSincronizacao = async () => {
    if (!isDbReady) return;
    if (!isTauri) {
      localStorage.removeItem('offline_fila_sincronizacao');
      return;
    }

    try {
      await dbInstance.execute('DELETE FROM fila_sincronizacao');
    } catch (err) {
      console.error('SGBD Offline: Erro ao limpar fila de sincronização:', err);
    }
  };

  return {
    isDbReady,
    dbError,
    salvarUsuariosLocal,
    salvarMateriaisLocal,
    salvarCautelasLocal,
    salvarCautelaItensLocal,
    adicionarCautelaLocal,
    atualizarUsuarioLocal,
    limparSenhaLocal,
    atualizarMaterialLocal,
    obterUsuariosLocal,
    obterMateriaisLocal,
    obterCautelasLocal,
    obterCautelaItensLocal,
    enfileirarTransacaoOffline,
    obterFilaSincronizacao,
    incrementarTentativaFila,
    reiniciarTentativasFila,
    removerTransacaoFila,
    limparFilaSincronizacao
  };
}

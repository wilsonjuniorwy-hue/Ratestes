import React, { useEffect, useRef, useState } from 'react';
import { CloudDownload } from 'lucide-react';

// Espera depois de uma atualização bem-sucedida, para cliques repetidos não gastarem dados
const ESPERA_MS = 60 * 1000;

interface BotaoAtualizarDadosProps {
  isOnline: boolean;
  atualizarDados: () => Promise<{ success: boolean; error?: string }>;
}

export function BotaoAtualizarDados({ isOnline, atualizarDados }: BotaoAtualizarDadosProps) {
  const [atualizando, setAtualizando] = useState(false);
  const [emEspera, setEmEspera] = useState(false);
  const [atualizadoAs, setAtualizadoAs] = useState('');
  const [erro, setErro] = useState('');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const handleClick = async () => {
    setAtualizando(true);
    setErro('');
    const resultado = await atualizarDados();
    setAtualizando(false);

    if (!resultado.success) {
      setErro(resultado.error || 'Falha ao atualizar.');
      return;
    }

    setAtualizadoAs(new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }));
    setEmEspera(true);
    timerRef.current = setTimeout(() => setEmEspera(false), ESPERA_MS);
  };

  // Ao voltar a internet, o aviso antigo de erro some sozinho
  useEffect(() => {
    if (isOnline) setErro('');
  }, [isOnline]);

  const detalhe = !isOnline ? 'Sem internet'
    : atualizando ? 'Atualizando...'
    : erro ? erro
    : atualizadoAs ? `Atualizado às ${atualizadoAs}`
    : '';

  return (
    <button
      type="button"
      id="btn-atualizar-dados"
      onClick={handleClick}
      disabled={!isOnline || atualizando || emEspera}
      className="flex items-center gap-2 bg-slate-900/60 border border-slate-800/80 hover:border-blue-900/60 px-3 py-1.5 rounded-lg font-mono transition-colors cursor-pointer disabled:cursor-default disabled:opacity-70"
      title={erro || 'Buscar agora no banco o que foi feito fora desta máquina'}
    >
      <CloudDownload className={`h-3.5 w-3.5 shrink-0 text-blue-400 ${atualizando ? 'animate-pulse' : ''}`} />
      <span className="flex flex-col text-left">
        <span className="text-[10px] font-bold uppercase text-slate-200">Atualizar dados</span>
        {detalhe && (
          <span className={`text-[9px] max-w-[220px] leading-tight line-clamp-2 ${erro && isOnline && !atualizando ? 'text-red-400' : 'text-slate-500'}`}>
            {detalhe}
          </span>
        )}
      </span>
    </button>
  );
}

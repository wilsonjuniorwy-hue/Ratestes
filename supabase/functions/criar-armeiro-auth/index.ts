// criar-armeiro-auth (versão segura – auditoria 25/09/2026)
// Cria o login (Supabase Auth) de um ARMEIRO que já tem ficha em "usuarios" e liga o login à ficha.
// Quem pode chamar: armeiro (só para armeiro do MESMO quartel) ou admin (qualquer quartel), com ficha ativa.
// O e-mail NUNCA vem do app: é montado aqui, igual ao da tela de login: matricula@slug-do-quartel.pm
// Não cria admin, não mexe em ficha que já tem login, não mexe em ficha apagada.
import { createClient } from 'npm:@supabase/supabase-js@2'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-device-uuid',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function resposta(status: number, corpo: Record<string, unknown>): Response {
  return new Response(JSON.stringify(corpo), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return resposta(405, { error: 'Método não permitido.' })

  try {
    const url = Deno.env.get('SUPABASE_URL') ?? ''
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? ''
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    if (!url || !anonKey || !serviceKey) {
      return resposta(500, { error: 'Configuração do servidor incompleta.' })
    }

    // 1. Quem está pedindo? (precisa estar logado)
    const authHeader = req.headers.get('Authorization') ?? ''
    if (!authHeader.startsWith('Bearer ')) {
      return resposta(401, { error: 'Não autorizado. Faça login como armeiro antes de cadastrar.' })
    }
    const clienteUsuario = createClient(url, anonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { data: dadosUsuario, error: erroUsuario } = await clienteUsuario.auth.getUser()
    const usuario = dadosUsuario?.user
    if (erroUsuario || !usuario) {
      return resposta(401, { error: 'Não autorizado. Faça login como armeiro antes de cadastrar.' })
    }

    const admin = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })

    // 2. A ficha de quem pede precisa estar ATIVA e ser armeiro ou admin
    const { data: quem, error: erroQuem } = await admin
      .from('usuarios')
      .select('matricula, perfil, id_quartel')
      .eq('auth_user_id', usuario.id)
      .is('deletado_em', null)
      .maybeSingle()
    if (erroQuem || !quem || (quem.perfil !== 'armeiro_gestor' && quem.perfil !== 'admin')) {
      return resposta(403, { error: 'Acesso negado. Somente armeiros ou administradores podem ativar o acesso de um armeiro.' })
    }

    // 3. Dados enviados (o campo "email", se vier, é IGNORADO)
    let corpo: Record<string, unknown> = {}
    try {
      corpo = await req.json()
    } catch {
      return resposta(400, { error: 'Pedido inválido.' })
    }
    const matricula = String(corpo?.matricula ?? '').trim().toUpperCase()
    const senha = String(corpo?.senha ?? '')

    if (!matricula || matricula.length > 60 || !/^[A-Z0-9.\-]+$/.test(matricula)) {
      return resposta(400, { error: 'Matrícula inválida.' })
    }
    if (senha.length < 6) {
      return resposta(400, { error: 'A senha precisa ter pelo menos 6 caracteres.' })
    }
    if (senha.length > 72) {
      return resposta(400, { error: 'A senha pode ter no máximo 72 caracteres.' })
    }

    // 4. A ficha do novo armeiro: ativa, tipo armeiro, ainda SEM login
    const { data: alvo, error: erroAlvo } = await admin
      .from('usuarios')
      .select('matricula, perfil, id_quartel, auth_user_id')
      .eq('matricula', matricula)
      .is('deletado_em', null)
      .maybeSingle()
    if (erroAlvo || !alvo) {
      return resposta(404, { error: 'Ficha do armeiro não encontrada (ou apagada).' })
    }
    if (alvo.perfil !== 'armeiro_gestor') {
      return resposta(403, { error: 'Por aqui só é possível ativar o acesso de armeiros.' })
    }
    if (alvo.auth_user_id) {
      return resposta(409, { error: 'Este armeiro já tem acesso ativado.' })
    }
    if (!alvo.id_quartel) {
      return resposta(400, { error: 'O armeiro precisa estar vinculado a um quartel.' })
    }
    if (quem.perfil !== 'admin' && alvo.id_quartel !== quem.id_quartel) {
      return resposta(403, { error: 'Você só pode ativar o acesso de armeiros do seu quartel.' })
    }

    // 5. Monta o e-mail igual à tela de login: matricula@slug.pm
    const { data: quartel, error: erroQuartel } = await admin
      .from('quarteis')
      .select('slug')
      .eq('id', alvo.id_quartel)
      .is('deletado_em', null)
      .maybeSingle()
    const slug = String(quartel?.slug ?? '').trim().toLowerCase()
    if (erroQuartel || !slug || !/^[a-z0-9\-]+$/.test(slug)) {
      return resposta(400, { error: 'Quartel do armeiro não encontrado ou com identificador inválido.' })
    }
    const email = `${matricula.toLowerCase()}@${slug}.pm`

    // 6. Cria o login já confirmado
    const { data: criado, error: erroCriar } = await admin.auth.admin.createUser({
      email,
      password: senha,
      email_confirm: true,
    })
    if (erroCriar || !criado?.user) {
      const msg = erroCriar?.message ?? 'erro desconhecido'
      if (/already|registered|exists/i.test(msg)) {
        return resposta(409, {
          error: `Já existe um login com o e-mail ${email}. O armeiro deve entrar com a senha desse login (o app liga o login à ficha no primeiro acesso), ou o administrador apaga esse login no painel do Supabase e tenta de novo.`,
        })
      }
      return resposta(400, { error: `O Supabase recusou a criação do login: ${msg}` })
    }
    const novoId = criado.user.id

    // 7. Liga o login à ficha (só se a ficha continuar sem login)
    const { data: ligados, error: erroLigar } = await admin
      .from('usuarios')
      .update({ auth_user_id: novoId })
      .eq('matricula', alvo.matricula)
      .is('auth_user_id', null)
      .is('deletado_em', null)
      .select('matricula')
    if (erroLigar || !ligados || ligados.length !== 1) {
      await admin.auth.admin.deleteUser(novoId)
      return resposta(500, { error: 'Não foi possível ligar o login à ficha. Nenhum login foi criado.' })
    }

    return resposta(200, {
      success: true,
      auth_user_id: novoId,
      email,
      message: `Acesso do armeiro ${alvo.matricula} ativado. Ele já pode entrar no sistema.`,
    })
  } catch (_err) {
    return resposta(500, { error: 'Erro interno ao ativar o acesso.' })
  }
})

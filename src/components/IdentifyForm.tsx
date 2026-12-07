import { useState, type FormEvent } from "react";
import type { Usuario } from "../lib/types";

const CHAVE = "amp-usuario";

export function usuarioSalvo(): Usuario | null {
  try {
    const u = JSON.parse(localStorage.getItem(CHAVE) ?? "null");
    return u?.nome && u?.orgao && u?.email ? u : null;
  } catch {
    return null;
  }
}

export function IdentifyForm({ inicial, onDone }: { inicial: Usuario | null; onDone: (u: Usuario) => void }) {
  const [nome, setNome] = useState(inicial?.nome ?? "");
  const [orgao, setOrgao] = useState(inicial?.orgao ?? "");
  const [email, setEmail] = useState(inicial?.email ?? "");
  const [aceite, setAceite] = useState(false);

  function enviar(e: FormEvent) {
    e.preventDefault();
    const usuario = { nome: nome.trim(), orgao: orgao.trim(), email: email.trim() };
    if (usuario.nome.length < 3 || usuario.orgao.length < 2) return;
    try {
      localStorage.setItem(CHAVE, JSON.stringify(usuario));
    } catch {
      /* navegador sem armazenamento: só não lembra na próxima visita */
    }
    onDone(usuario);
  }

  return (
    <form className="identify-form" onSubmit={enviar}>
      <h2 className="step-title">Antes de começar</h2>
      <p className="step-subtitle">Identifique-se para usar o assistente.</p>

      <div className="review-card">
        <label className="review-field">
          Nome
          <input type="text" autoComplete="name" required minLength={3} maxLength={120} value={nome} onChange={(e) => setNome(e.target.value)} />
        </label>
        <label className="review-field">
          Órgão
          <input type="text" autoComplete="organization" required minLength={2} maxLength={120} placeholder="Ex: SEAD" value={orgao} onChange={(e) => setOrgao(e.target.value)} />
        </label>
        <label className="review-field">
          E-mail
          <input type="email" autoComplete="email" required maxLength={160} value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label className="identify-consent">
          <input type="checkbox" required checked={aceite} onChange={(e) => setAceite(e.target.checked)} />
          <span>
            Concordo que meu nome, órgão e e-mail sejam guardados, com a data e o nome do processo analisado, para o
            acompanhamento do uso deste serviço. Posso pedir a exclusão ao responsável pelo serviço.
          </span>
        </label>
      </div>

      <div className="identify-nav">
        <button type="submit" className="continue-button">
          Começar →
        </button>
      </div>
    </form>
  );
}

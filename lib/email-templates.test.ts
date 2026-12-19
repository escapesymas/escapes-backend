import { describe, it, expect } from 'vitest';

import { renderEmail } from './email-templates.js';

describe('plantilla chat-rating (correo de valoración)', () => {
  const data = { customerName: 'Miguel', agentName: 'Uri', chatUrl: 'https://escapesymas.com/?chat=1' };

  it('pide la valoración y lleva al chat', () => {
    const r = renderEmail('chat-rating', data);
    expect(r.subject).toContain('¿Qué tal te hemos atendido?');
    expect(r.text).toContain('Miguel');
    expect(r.text).toContain('valoración');
    expect(r.text).toContain(data.chatUrl);
    expect(r.html).toContain(data.chatUrl);
  });

  it('sin nombre de cliente ni de asesor el texto sigue teniendo sentido', () => {
    const r = renderEmail('chat-rating', { chatUrl: 'https://escapesymas.com/?chat=1' });
    expect(r.text).not.toContain('undefined');
    expect(r.text).toContain('Hola');
    expect(r.text).toContain('valoración');
  });

  it('el texto plano no repite la firma con saltos de más', () => {
    const r = renderEmail('chat-rating', data);
    expect(r.text).not.toContain('\n\n\n');
  });
});

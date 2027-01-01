#!/usr/bin/env python3
"""Lleva al panel de la tienda los correos de clientes de info@ (ver lib/customer-mail.ts).

Se ejecuta en el servidor cada 2 minutos (escapes-correos-clientes.timer). Solo lee el buzón: no marca, mueve ni borra
nada. Instalar o actualizar: instalar.sh. Apagar: systemctl disable --now escapes-correos-clientes.timer
"""
import email
import html
import json
import re
import subprocess
import sys
from email import policy
from email.header import decode_header, make_header

BUZON = 'info@escapesymas.com'
CARPETAS = ('Clientes', 'INBOX', 'Sent')
DESDE = '60d'
MAX_CUERPO = 20000


def ejecutar(args, entrada=None):
    return subprocess.run(args, input=entrada, capture_output=True, check=True, timeout=120).stdout


def contenedor(nombre):
    ids = ejecutar(['docker', 'ps', '-q', '-f', f'name={nombre}']).split()
    if not ids:
        raise SystemExit(f'No encuentro el contenedor {nombre}')
    return ids[0].decode()


def decodificar(valor):
    try:
        return ' '.join(str(make_header(decode_header(valor or ''))).split())
    except Exception:
        return ' '.join((valor or '').split())


def cabeceras(poste, carpeta):
    salida = ejecutar(['docker', 'exec', poste, 'doveadm', '-f', 'json', 'fetch', '-u', BUZON,
                       'uid flags date.received hdr.from hdr.to hdr.reply-to hdr.subject hdr.message-id',
                       'mailbox', carpeta, 'SINCE', DESDE])
    for m in json.loads(salida or b'[]'):
        yield {
            'folder': carpeta,
            'uid': m['uid'],
            'messageId': (m.get('hdr.message-id') or '').strip() or f'<{carpeta}-{m["uid"]}@sin-id>',
            'from': decodificar(m.get('hdr.from')),
            'to': decodificar(m.get('hdr.to')),
            'replyTo': decodificar(m.get('hdr.reply-to')),
            'subject': decodificar(m.get('hdr.subject')),
            'date': m['date.received'].replace(' ', 'T') + 'Z',
            'seen': '\\Seen' in (m.get('flags') or ''),
        }


def a_texto(parte):
    try:
        contenido = parte.get_content()
    except Exception:
        contenido = (parte.get_payload(decode=True) or b'').decode('utf-8', 'replace')
    if parte.get_content_type() == 'text/html':
        contenido = re.sub(r'(?is)<(style|script|head)\b.*?</\1>', '', contenido)
        contenido = re.sub(r'(?i)<br\s*/?>|</(p|div|tr|h[1-6]|li)>', '\n', contenido)
        contenido = html.unescape(re.sub(r'<[^>]+>', '', contenido))
        contenido = '\n'.join(linea.strip() for linea in contenido.splitlines())
    return re.sub(r'\n{3,}', '\n\n', contenido.replace('\r', '').replace('\x00', '')).strip()


def completar(poste, cabecera):
    crudo = ejecutar(['docker', 'exec', poste, 'doveadm', 'fetch', '-u', BUZON, 'text',
                      'mailbox', cabecera['folder'], 'uid', cabecera['uid']])
    mensaje = email.message_from_bytes(crudo.removeprefix(b'text:\n').rstrip(b'\x0c\n'), policy=policy.default)
    parte = mensaje.get_body(preferencelist=('plain', 'html'))
    return {
        **cabecera,
        'body': a_texto(parte)[:MAX_CUERPO] if parte else '',
        'attachments': [a.get_filename() or a.get_content_type() for a in mensaje.iter_attachments()][:20],
    }


def tienda(api, modo, datos):
    salida = ejecutar(['docker', 'exec', '-i', '-w', '/app/server', api, 'node', 'dist/lib/customer-mail-cli.js', modo],
                      json.dumps(datos).encode())
    return json.loads(salida.strip().splitlines()[-1])


def main():
    poste = contenedor('mailserver-')
    api = contenedor('wg90')
    todas = [c for carpeta in CARPETAS for c in cabeceras(poste, carpeta)]
    pedidas = {(p['folder'], p['uid']) for p in tienda(api, 'planificar', todas)}
    mensajes = [completar(poste, c) for c in todas if (c['folder'], c['uid']) in pedidas]
    nuevos = 0
    for i in range(0, len(mensajes), 20):
        nuevos += tienda(api, 'guardar', mensajes[i:i + 20])['guardados']
    if nuevos:
        print(f'Correos nuevos en el panel: {nuevos}')


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError as e:
        # Sin la orden entera: llevaría datos del correo. Solo qué ha fallado.
        print((e.stderr or b'').decode('utf-8', 'replace')[-800:], file=sys.stderr)
        sys.exit(1)

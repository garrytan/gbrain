"""A made-up private network for attachment-e2e.sh: run as root on a throwaway macOS runner.

It adds a network interface that holds the Mac's made-up address, and stands in for three other machines on the far side of
it. Each has a SOCKS5 proxy on 127.0.0.1, so a program that uses that proxy reaches the Mac from that machine's address.
The other machines' side of TCP is done here, one connection at a time, because the helper refuses the Mac's own addresses.
"""
import os
import random
import select
import socket
import struct
import subprocess
import sys
import threading
import time

MAC = '100.100.0.1'
MACHINES = {18055: '100.64.0.10', 18056: '100.64.0.11', 18057: '100.64.0.12'}
SYN, FIN, RST, PSH, ACK = 2, 1, 4, 8, 16


def open_interface():
    tun = socket.socket(socket.AF_SYSTEM, socket.SOCK_DGRAM, socket.SYSPROTO_CONTROL)
    tun.connect('com.apple.net.utun_control')
    name = tun.getsockopt(socket.SYSPROTO_CONTROL, 2, 64).rstrip(b'\0').decode()
    subprocess.run(['ifconfig', name, 'inet', MAC, '100.64.0.10', 'up'], check=True)
    subprocess.run(['route', '-q', 'add', '-net', '100.64.0.0/24', '-interface', name], check=True)
    return tun.fileno(), struct.pack('>I', socket.AF_INET), tun


def checksum(data):
    if len(data) % 2:
        data += b'\0'
    total = sum(struct.unpack('>%dH' % (len(data) // 2), data))
    while total >> 16:
        total = (total & 0xffff) + (total >> 16)
    return ~total & 0xffff


def packet(source, port, target, target_port, seq, ack, flags, data=b''):
    ends = socket.inet_aton(source) + socket.inet_aton(target)
    options = struct.pack('>BBH', 2, 4, 1300) if flags & SYN else b''
    head = struct.pack('>HHIIBBHHH', port, target_port, seq, ack, (20 + len(options)) // 4 << 4, flags, 65535, 0, 0) + options
    total = checksum(ends + struct.pack('>BBH', 0, 6, len(head) + len(data)) + head + data)
    head = head[:16] + struct.pack('>H', total) + head[18:]
    ip = struct.pack('>BBHHHBBH', 0x45, 0, 20 + len(head) + len(data), random.randrange(65536), 0, 64, 6, 0) + ends
    return ip[:10] + struct.pack('>H', checksum(ip)) + ip[12:] + head + data


class Network:
    def __init__(self):
        self.fd, self.prefix, self.keep = open_interface()
        self.lock = threading.Lock()

    def exchange(self, source, target, target_port, client):
        """Relays one request and its whole answer between the proxy's client and the Mac."""
        with self.lock:
            port, seq, ack = random.randrange(20000, 60000), random.randrange(1 << 31), 0
            write = lambda flags, data=b'': os.write(self.fd, self.prefix + packet(source, port, target, target_port, seq, ack, flags, data))
            is_open, unsent, last, deadline = False, b'', 0, time.time() + 90
            write(SYN)
            last = time.time()
            while time.time() < deadline:
                ready = select.select([self.fd] + ([client] if is_open else []), [], [], 0.2)[0]
                if client in ready:
                    data = client.recv(1200)
                    if not data:
                        return write(RST | ACK)
                    client.setblocking(True)
                    unsent += data
                    write(PSH | ACK, unsent)
                    last = time.time()
                if self.fd in ready:
                    raw = os.read(self.fd, 65536)[len(self.prefix):]
                    size = (raw[0] & 15) * 4
                    if raw[0] >> 4 != 4 or raw[9] != 6 or raw[12:20] != socket.inet_aton(target) + socket.inet_aton(source):
                        continue
                    tcp = raw[size:struct.unpack('>H', raw[2:4])[0]]
                    theirs, ours, their_seq, their_ack, offset, flags = struct.unpack('>HHIIBB', tcp[:14])
                    if (theirs, ours) != (target_port, port):
                        continue
                    data = tcp[(offset >> 4) * 4:]
                    if flags & RST:
                        return client.close()
                    if not is_open:
                        if flags & (SYN | ACK) != SYN | ACK:
                            continue
                        seq, ack, is_open = seq + 1, their_seq + 1, True
                        write(ACK)
                        client.sendall(b'\5\0\0\1\0\0\0\0\0\0')
                        continue
                    done = their_ack - seq
                    if 0 < done <= len(unsent):
                        seq, unsent = their_ack, unsent[done:]
                    if their_seq == ack:
                        ack += len(data) + (1 if flags & FIN else 0)
                        if data:
                            client.sendall(data)
                    if data or flags & FIN:
                        write(ACK)
                    if flags & FIN and their_seq + len(data) + 1 == ack:
                        write(FIN | ACK)
                        return None
                if time.time() - last > 1 and (unsent or not is_open):
                    write(PSH | ACK, unsent) if is_open else write(SYN)
                    last = time.time()


def exactly(client, count):
    data = b''
    while len(data) < count:
        more = client.recv(count - len(data))
        if not more:
            raise ConnectionError('the client left')
        data += more
    return data


def serve(network, source, listener):
    while True:
        client = listener.accept()[0]
        try:
            exactly(client, exactly(client, 2)[1])
            client.sendall(b'\5\0')
            kind = exactly(client, 4)[3]
            target = socket.inet_ntoa(exactly(client, 4)) if kind == 1 else exactly(client, exactly(client, 1)[0]).decode()
            port = struct.unpack('>H', exactly(client, 2))[0]
            network.exchange(source, target, port, client)
        except OSError as error:
            print('%s: %s' % (source, error), file=sys.stderr, flush=True)
        finally:
            client.close()


if __name__ == '__main__':
    net = Network()
    for proxy_port, machine in MACHINES.items():
        sock = socket.socket()
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(('127.0.0.1', proxy_port))
        sock.listen(8)
        threading.Thread(target=serve, args=(net, machine, sock), daemon=True).start()
    print('ready', flush=True)
    while True:
        time.sleep(60)

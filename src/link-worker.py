"""Private JSON worker: yt-dlp extraction + bounded local media download.

No bot framework, third-party parsing service, browser cookies or shell commands.
Only a sanitized result or a stable error code is written to stdout.
"""
import contextlib
import html
import hashlib
import http.client
import ipaddress
import json
import math
import os
from pathlib import Path
import random
import re
import shutil
import socket
import struct
import subprocess
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from functools import lru_cache
from email.utils import parsedate_to_datetime
from http.cookiejar import Cookie, CookieJar, MozillaCookieJar
from html.parser import HTMLParser
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse, urlunparse, parse_qs, parse_qsl, unquote, urlencode
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler, HTTPCookieProcessor, HTTPHandler, HTTPSHandler


class ParseError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


original_getaddrinfo = socket.getaddrinfo


def public_addresses(addresses):
    for address in addresses:
        ip = ipaddress.ip_address(address[4][0].split('%')[0])
        mapped = getattr(ip, 'ipv4_mapped', None)
        if not ip.is_global or (mapped and not mapped.is_global):
            raise ParseError('blocked')
    return addresses


def safe_url(value):
    parsed = urlparse(value)
    if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password:
        raise ParseError('blocked')
    if parsed.port not in (None, 80, 443):
        raise ParseError('blocked')
    return value


def install_network_guard():
    original = socket.getaddrinfo

    def guarded(host, port, *args, **kwargs):
        return public_addresses(original(host, port, *args, **kwargs))

    socket.getaddrinfo = guarded


def proxy_public_addresses(host, port, resolver, timeout=15):
    """Resolve over the proxy's TLS connection, then reject and pin non-public answers."""
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal:
        family = socket.AF_INET if literal.version == 4 else socket.AF_INET6
        return public_addresses([(family, socket.SOCK_STREAM, 0, '', (str(literal), port))])
    doh_endpoints = ('https://1.1.1.1/dns-query', 'https://8.8.8.8/resolve')
    for endpoint in doh_endpoints:
        for record_type, family in [('A', socket.AF_INET), ('AAAA', socket.AF_INET6)]:
            request = Request(endpoint + '?' + urlencode({'name': host, 'type': record_type}),
                              headers={'Accept': 'application/dns-json'})
            try:
                with resolver.open(request, timeout=timeout) as response:
                    data = response.read(65537)
            except ParseError as error:
                if error.code == 'blocked':
                    raise
                continue
            except Exception:
                continue
            if len(data) > 65536:
                continue
            try:
                payload = json.loads(data)
            except ValueError:
                continue
            if payload.get('Status') != 0:
                continue
            addresses = []
            for answer in payload.get('Answer') or []:
                if answer.get('type') == (1 if record_type == 'A' else 28):
                    ip = ipaddress.ip_address(answer['data'])
                    if ip.version != (4 if record_type == 'A' else 6):
                        raise ParseError('network')
                    addresses.append((family, socket.SOCK_STREAM, 0, '', (str(ip), port)))
            if addresses:
                return public_addresses(addresses)
    raise ParseError('network')


def network_opener(cookie_file=None, proxy_url=''):
    """Pin public destinations before SOCKS5; only the administrator's proxy may be private."""
    handlers = [ProxyHandler({}), SafeRedirect()]
    if cookie_file and cookie_file.is_file() and not cookie_file.is_symlink():
        handlers.append(HTTPCookieProcessor(metadata_cookies(cookie_file)))
    if proxy_url:
        proxy = urlparse(proxy_url)
        try:
            port = proxy.port
        except ValueError:
            raise ParseError('proxy') from None
        if proxy.scheme != 'socks5' or not proxy.hostname or not port or proxy.username or proxy.password \
                or proxy.path not in ('', '/') or proxy.query or proxy.fragment:
            raise ParseError('proxy')
        # Resolve the explicitly configured endpoint separately from media destinations.
        endpoints = original_getaddrinfo(proxy.hostname, port, 0, socket.SOCK_STREAM)
        resolved = {}

        def recv_exact(sock, size):
            result = b''
            while len(result) < size:
                block = sock.recv(size - len(result))
                if not block:
                    raise OSError('SOCKS connection closed')
                result += block
            return result

        def connect(address, timeout=15, source_address=None):
            if address not in resolved:
                resolved[address] = proxy_public_addresses(address[0], address[1], dns_opener, timeout)
            destinations = public_addresses(resolved[address])
            if not destinations:
                raise OSError('No public destination')
            target = next((item for item in destinations if item[0] == socket.AF_INET), destinations[0])
            family, _, _, _, destination = target
            last_error = None
            for proxy_family, kind, protocol, _, endpoint in endpoints:
                sock = socket.socket(proxy_family, kind, protocol)
                try:
                    sock.settimeout(timeout)
                    if source_address:
                        sock.bind(source_address)
                    sock.connect(endpoint)
                    sock.sendall(b'\x05\x01\x00')
                    if recv_exact(sock, 2) != b'\x05\x00':
                        raise OSError('SOCKS authentication unsupported')
                    kind = 1 if family == socket.AF_INET else 4
                    sock.sendall(b'\x05\x01\x00' + bytes([kind]) + socket.inet_pton(family, destination[0]) + struct.pack('!H', address[1]))
                    reply = recv_exact(sock, 4)
                    if reply[:2] != b'\x05\x00':
                        raise OSError('SOCKS connect failed')
                    size = {1: 4, 4: 16}.get(reply[3])
                    if reply[3] == 3:
                        size = recv_exact(sock, 1)[0]
                    if size is None:
                        raise OSError('Invalid SOCKS response')
                    recv_exact(sock, size + 2)
                    return sock
                except OSError as error:
                    last_error = error
                    sock.close()
            raise last_error or OSError('Proxy unavailable')

        def connection(base):
            def create(*args, **kwargs):
                result = base(*args, **kwargs)
                result._create_connection = connect
                return result
            return create

        class SocksHTTP(HTTPHandler):
            def http_open(self, request):
                return self.do_open(connection(http.client.HTTPConnection), request)

        class SocksHTTPS(HTTPSHandler):
            def https_open(self, request):
                return self.do_open(connection(http.client.HTTPSConnection), request, context=self._context)

        class NoDNSRedirect(HTTPRedirectHandler):
            def redirect_request(self, *_args, **_kwargs):
                raise ParseError('network')

        # A literal, certificate-verified resolver avoids polluted system DNS and recursive lookups.
        dns_opener = build_opener(ProxyHandler({}), NoDNSRedirect(), SocksHTTPS())
        handlers.extend([SocksHTTP(), SocksHTTPS()])
    return build_opener(*handlers)


class SafeRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        safe_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


opener = build_opener(ProxyHandler({}), SafeRedirect())
agent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36'
MAX_LINK_IMAGES = 9
MAX_LINK_MEDIA_BYTES = 400 * 1024 * 1024


def metadata_cookies(path):
    jar = MozillaCookieJar(str(path))
    jar.load(ignore_discard=True, ignore_expires=True)
    for cookie in list(jar):
        if cookie.expires == 0:
            cookie.expires = None
            cookie.discard = True
        elif cookie.expires is not None and cookie.expires < time.time():
            jar.clear(cookie.domain, cookie.path, cookie.name)
    return jar


def read_public(url, limit, accept='*/*', headers=None, data=None, method=None, timeout=None):
    host = (urlparse(safe_url(url)).hostname or '').lower()
    if timeout is None:
        if host.endswith('amemv.com'):
            timeout = 6
        elif host.endswith('iesdouyin.com') or limit == 0:
            timeout = 8
        else:
            timeout = 15
    request = Request(url, data=data, method=method, headers={'User-Agent': agent, 'Accept': accept, **(headers or {})})
    with opener.open(request, timeout=timeout) as response:
        safe_url(response.url)
        if limit == 0:
            return b'', response.headers.get('Content-Type', ''), response.url
        size = int(response.headers.get('Content-Length') or 0)
        if size > limit:
            raise ParseError('size')
        body = response.read(limit + 1)
        if len(body) > limit:
            raise ParseError('size')
        return body, response.headers.get('Content-Type', ''), response.url


class Metadata(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.meta, self.in_title, self.title = {}, False, ''

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == 'meta':
            key = (values.get('property') or values.get('name') or '').lower()
            if values.get('content'):
                self.meta.setdefault(key, values['content'])
        if tag == 'title':
            self.in_title = True

    def handle_endtag(self, tag):
        if tag == 'title':
            self.in_title = False

    def handle_data(self, value):
        if self.in_title:
            self.title += value[:1000]


def clean(value, limit):
    return re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', '', html.unescape(str(value or '')))[:limit].strip()


def page_metadata(url):
    data, content_type, final = read_public(url, 2 * 1024 * 1024, 'text/html')
    if 'html' not in content_type:
        raise ParseError('unsupported')
    parser = Metadata()
    parser.feed(data.decode('utf-8', errors='replace'))
    title = clean(parser.meta.get('og:title') or parser.meta.get('twitter:title') or parser.title, 200)
    if not title or re.search(r'安全验证|验证码|访问受限|登录后|sign in|log in|just a moment', title, re.I):
        raise ParseError('login')
    return {'title': title, 'description': parser.meta.get('og:description') or parser.meta.get('description') or '',
            'uploader': parser.meta.get('author') or '', 'thumbnails': [{'url': parser.meta.get('og:image') or parser.meta.get('twitter:image')}],
            'has_video': bool(parser.meta.get('og:video') or parser.meta.get('og:video:url') or parser.meta.get('twitter:player:stream')),
            'webpage_url': final}


mobile_agent = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'


def bilibili_dynamic_id(url):
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if host != 'bilibili.com' and not host.endswith('.bilibili.com'):
        return None
    match = re.fullmatch(r'/(\d{5,25})/?', parsed.path) if host == 't.bilibili.com' else None
    match = match or re.fullmatch(r'/(?:opus|dynamic)/(\d{5,25})/?', parsed.path)
    value = match.group(1) if match else ''
    if not value and re.fullmatch(r'/(?:opus|dynamic)/?', parsed.path):
        query = parse_qs(parsed.query)
        value = query.get('dynamic_id', query.get('id', ['']))[0]
    return value if re.fullmatch(r'\d{5,25}', value) else None


def bilibili_url(url):
    """Resolve App short links and use the desktop URL accepted by the video extractor."""
    parsed = urlparse(safe_url(url))
    host = (parsed.hostname or '').lower()
    if host == 'b23.tv' or host.endswith('.b23.tv'):
        _, _, url = read_public(url, 0, 'text/html', {'User-Agent': mobile_agent})
        parsed = urlparse(safe_url(url))
        host = (parsed.hostname or '').lower()
    if host != 'bilibili.com' and not host.endswith('.bilibili.com'):
        raise ParseError('unsupported')
    dynamic_id = bilibili_dynamic_id(url)
    if dynamic_id:
        return 'https://t.bilibili.com/' + dynamic_id
    query = parse_qs(parsed.query)
    match = re.match(r'^/(?:video|mobile/video)/(BV[\da-zA-Z]{10}|av\d+)(?:/|$)', parsed.path, re.I)
    video_id = match.group(1) if match else query.get('bvid', [''])[0]
    if not video_id and re.fullmatch(r'\d+', query.get('aid', [''])[0]):
        video_id = 'av' + query['aid'][0]
    if re.fullmatch(r'(?:BV[\da-zA-Z]{10}|av\d+)', video_id, re.I):
        video_id = 'BV' + video_id[2:] if video_id.lower().startswith('bv') else video_id.lower()
        page = query.get('p', [''])[0]
        return 'https://www.bilibili.com/video/' + video_id + ('?p=' + page if re.fullmatch(r'[1-9]\d{0,3}', page) else '')
    return url


def bilibili_dynamic_info(item, post_id, depth=0):
    """Read only this dynamic and its embedded original; never traverse recommendations."""
    if not isinstance(item, dict) or depth > 3 or str(item.get('id_str') or '') != post_id:
        raise ParseError('unsupported')
    if item.get('type') == 'DYNAMIC_TYPE_NONE' or item.get('visible') is False:
        raise ParseError('unsupported')
    modules = item.get('modules') or {}
    author = modules.get('module_author') or {}
    dynamic = modules.get('module_dynamic') or {}
    major = dynamic.get('major') or {}
    opus = major.get('opus') or {}
    summary = opus.get('summary') or dynamic.get('desc') or {}
    text = clean(summary.get('text') or ''.join(str(node.get('text') or '') for node in summary.get('rich_text_nodes', []) if isinstance(node, dict)), 1000)
    pictures = opus.get('pics') or (major.get('draw') or {}).get('items') or []
    groups = []
    for picture in pictures[:40]:
        if not isinstance(picture, dict):
            continue
        image = picture.get('url') or picture.get('src')
        if isinstance(image, str) and image.startswith(('http://', 'https://', '//')):
            # Strip Bilibili CDN resize/format instructions, keeping the original image.
            groups.append([image.split('@', 1)[0]])
    archive = major.get('archive') or {}
    live = major.get('live') or major.get('live_rcmd') or {}
    live_url = live.get('jump_url') or live.get('url') or ''
    if isinstance(live_url, str) and live_url.startswith('//'):
        live_url = 'https:' + live_url
    if not isinstance(live_url, str) or not re.fullmatch(r'https://live\.bilibili\.com/\d+(?:\?[^\s]*)?', live_url):
        live_url = None
    bvid = archive.get('bvid') or ''
    video_url = 'https://www.bilibili.com/video/' + bvid if re.fullmatch(r'BV[\da-zA-Z]{10}', bvid) else None
    if not video_url:
        jump = archive.get('jump_url') or (major.get('pgc') or {}).get('jump_url') or ''
        if isinstance(jump, str) and jump:
            jump = 'https:' + jump if jump.startswith('//') else jump
            parsed = urlparse(jump)
            if parsed.hostname in ('www.bilibili.com', 'm.bilibili.com', 'bilibili.com') and re.match(r'^/(?:video/|bangumi/play/)', parsed.path):
                video_url = bilibili_url(jump)
    title = clean(opus.get('title') or archive.get('title') or live.get('title') or text.split('\n', 1)[0], 200)
    description = text
    if item.get('type') == 'DYNAMIC_TYPE_FORWARD':
        original = item.get('orig') or {}
        original_id = str(original.get('id_str') or '')
        if re.fullmatch(r'\d{5,25}', original_id) and original.get('type') != 'DYNAMIC_TYPE_NONE':
            source = bilibili_dynamic_info(original, original_id, depth + 1)
            description = clean(text + '\n\n转发自 ' + (source['uploader'] or '原作者') + '：\n' + (source['description'] or source['title']), 1000)
            groups = groups or source['image_groups']
            video_url = video_url or source.get('video_url')
            title = title or source['title']
        else:
            description = clean(text + '\n\n原动态已删除或不可见', 1000)
    if not title and not description and not groups and not video_url and not live_url:
        raise ParseError('unsupported')
    cover = archive.get('cover') or (major.get('pgc') or {}).get('cover') or live.get('cover')
    return {'title': title or clean(author.get('name') or '哔哩哔哩', 100) + '的动态',
            'description': description, 'uploader': clean(author.get('name'), 100), 'uploader_id': str(author.get('mid') or ''),
            'timestamp': author.get('pub_ts'), 'avatar': author.get('face'), 'image_groups': groups,
            'thumbnail': cover, 'webpage_url': 'https://t.bilibili.com/' + post_id,
            'video_url': video_url, 'own_video': bool(video_url) and item.get('type') != 'DYNAMIC_TYPE_FORWARD',
            'live_url': live_url, 'has_video': bool(video_url), 'is_album': not bool(video_url)}


def bilibili_dynamic(url):
    post_id = bilibili_dynamic_id(url)
    if not post_id:
        return None
    payload, _, _ = read_public('https://api.bilibili.com/x/polymer/web-dynamic/v1/detail?' +
                                urlencode({'id': post_id, 'features': 'itemOpusStyle'}), 2 * 1024 * 1024,
                                'application/json', {'Referer': 'https://t.bilibili.com/' + post_id})
    data = json.loads(payload)
    if data.get('code') in (-101, -111, -352, -403, -412):
        raise ParseError('login')
    if data.get('code') != 0:
        raise ParseError('unsupported')
    return bilibili_dynamic_info((data.get('data') or {}).get('item'), post_id)


def bilibili_feed(input_data):
    global opener
    uid = str(input_data.get('uid') or '')
    if not re.fullmatch(r'[1-9]\d{0,19}', uid):
        raise ParseError('unsupported')
    install_network_guard()
    cookies = Path(input_data.get('cookieFile', ''))
    if cookies.is_file() and not cookies.is_symlink():
        opener = build_opener(ProxyHandler({}), SafeRedirect(), HTTPCookieProcessor(metadata_cookies(cookies)))
    data = bilibili_api('polymer/web-dynamic/v1/feed/space', {
        'host_mid': uid, 'timezone_offset': -480, 'features': 'itemOpusStyle'})
    rows = data.get('items') if isinstance(data, dict) else None
    if not isinstance(rows, list):
        raise ParseError('output')
    items = []
    for item in rows[:100]:
        if not isinstance(item, dict):
            continue
        post_id = str(item.get('id_str') or '')
        author = (item.get('modules') or {}).get('module_author') or {}
        if not re.fullmatch(r'\d{5,25}', post_id) or str(author.get('mid') or '') != uid:
            continue
        try:
            info = bilibili_dynamic_info(item, post_id)
        except ParseError:
            continue
        info['id'] = post_id
        items.append(info)
    if not items:
        raise ParseError('upstream_empty')
    return {'items': items}


def douyin_id(url):
    parsed = urlparse(url)
    host = parsed.hostname or ''
    if not any(host == root or host.endswith('.' + root) for root in ('douyin.com', 'iesdouyin.com')):
        raise ParseError('unsupported')
    match = re.search(r'/(?:share/)?(?:video|note|slides)/(\d+)', parsed.path)
    value = match.group(1) if match else parse_qs(parsed.query).get('modal_id', [''])[0]
    return value if re.fullmatch(r'\d{10,25}', value) else None


def find_douyin_item(value, video_id, depth=0):
    # Feed endpoints can return recommendations. Only use the requested work, never the first item.
    if depth > 12:
        return None
    if isinstance(value, dict):
        if str(value.get('aweme_id') or value.get('awemeId')) == video_id and ('video' in value or 'images' in value):
            return value
        for child in value.values():
            if isinstance(child, (dict, list)):
                found = find_douyin_item(child, video_id, depth + 1)
                if found:
                    return found
    elif isinstance(value, list):
        for child in value[:50]:
            found = find_douyin_item(child, video_id, depth + 1)
            if found:
                return found
    return None


def _douyin_play_dimensions(address, video, url):
    width, height = positive(address.get('width')), positive(address.get('height'))
    if width and height:
        return width, height
    # 分享页的 video 宽高属于原片。播放地址缺少尺寸时，ratio 标明实际请求的短边。
    ratio = parse_qs(urlparse(url).query).get('ratio', [''])[0]
    match = re.fullmatch(r'([1-9][0-9]{1,3})p', ratio, re.I)
    source_width, source_height = positive(video.get('width')), positive(video.get('height'))
    if not match:
        return width or source_width, height or source_height
    short_side = int(match.group(1))
    if not source_width or not source_height:
        return None, short_side
    scale = short_side / min(source_width, source_height)
    return round(source_width * scale), round(source_height * scale)


def _douyin_no_watermark_url(url):
    """将抖音官方分享页的 /playwm/ 水印地址改写为无水印 /play/ 地址，并移除 logo_name 参数。"""
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if not any(host == root or host.endswith('.' + root) for root in ('snssdk.com', 'iesdouyin.com', 'douyin.com')):
        return None
    new_path = re.sub(r'/playwm(?=/|$)', '/play', parsed.path, count=1)
    if new_path == parsed.path:
        return None
    query_items = [(k, v) for k, v in parse_qsl(parsed.query, keep_blank_values=True) if k.lower() != 'logo_name']
    rebuilt = urlunparse(parsed._replace(path=new_path, query=urlencode(query_items)))
    safe_url(rebuilt)
    return rebuilt


def douyin_item_info(item, video_id):
    status = item.get('status') or {}
    if status.get('is_private') or status.get('is_delete'):
        raise ParseError('login')
    author, video = item.get('author') or {}, item.get('video') or {}
    images = item.get('images') or []
    cover = ((video.get('cover') or {}).get('url_list') or (video.get('origin_cover') or {}).get('url_list') or [None])[0]
    avatar = ((author.get('avatar_thumb') or {}).get('url_list') or (author.get('avatar_larger') or {}).get('url_list') or [None])[0]
    info = {'id': video_id, 'title': item.get('desc') or '抖音分享', 'description': item.get('desc') or '',
            'uploader': author.get('nickname') or author.get('unique_id') or '',
            'duration': positive(video.get('duration')) / 1000, 'formats': [], 'thumbnails': [],
            'timestamp': positive(item.get('create_time')) or None,
            'webpage_url': f'https://www.douyin.com/video/{video_id}', 'http_headers': {'Referer': 'https://www.douyin.com/'}}
    if isinstance(cover, str):
        info['thumbnail'] = cover
    if isinstance(avatar, str):
        info['avatar'] = avatar
    if images:
        info['is_album'] = True
        info['image_groups'] = []
        for image in images[:20]:
            urls = list(dict.fromkeys(value for value in (
                (image.get('url_list') or []) + ((image.get('display_image') or {}).get('url_list') or [])
            ) if isinstance(value, str) and value.startswith(('http://', 'https://', '//'))))
            if urls:
                info['image_groups'].append(urls)
                info['thumbnails'].append({'url': urls[0]})
        return info
    streams = [(stream.get('play_addr') or {}, stream) for stream in video.get('bit_rate') or []]
    streams += [(video.get(key) or {}, video) for key in ('play_addr_h264', 'play_addr', 'play_addr_lowbr')]
    seen = set()
    for address, stream in streams:
        clean_urls, fallback_urls = [], []
        for url in address.get('url_list') or []:
            if not isinstance(url, str):
                continue
            safe_url(url)
            no_wm = _douyin_no_watermark_url(url)
            if no_wm:
                if no_wm not in seen:
                    seen.add(no_wm)
                    clean_urls.append(no_wm)
                if url not in seen:
                    fallback_urls.append(url)
            elif url not in seen:
                seen.add(url)
                clean_urls.append(url)
        candidates = clean_urls
        for fb in fallback_urls:
            if fb not in seen:
                seen.add(fb)
                candidates.append(fb)
        if not candidates:
            continue
        width, height = _douyin_play_dimensions(address, video, candidates[0])
        info['formats'].append({'format_id': f'douyin-{len(info["formats"]) + 1}', 'url': candidates[0],
                                'backup_urls': candidates[1:4], 'ext': 'mp4',
                                'width': width, 'height': height,
                                'filesize': positive(address.get('data_size')) or None,
                                'tbr': positive(stream.get('bit_rate')) / 1000 or None,
                                'vcodec': 'hevc' if stream.get('is_h265') else 'h264', 'acodec': 'aac'})
    if not info['formats']:
        raise ParseError('format')
    return info


def _douyin_share_page(video_id, no_cache=False):
    headers = {'User-Agent': mobile_agent, **({'Cache-Control': 'no-cache'} if no_cache else {})}
    data, _, _ = read_public(f'https://www.iesdouyin.com/share/video/{video_id}', 4 * 1024 * 1024, 'text/html', headers)
    page = data.decode('utf-8', errors='replace')
    match = re.search(r'(?:window\.)?_ROUTER_DATA\s*=\s*', page)
    value = None
    try:
        if match:
            value = json.JSONDecoder().raw_decode(page[match.end():].lstrip())[0]
        else:
            render = re.search(r'<script[^>]*\bid=["\']RENDER_DATA["\'][^>]*>(.*?)</script>', page, re.S)
            if render:
                value = json.loads(unquote(render.group(1)))
    except (ValueError, TypeError):
        pass
    return find_douyin_item(value, video_id)


def douyin_info(url):
    video_id = douyin_id(url)
    if not video_id:
        _, _, final = read_public(url, 0, 'text/html', {'User-Agent': mobile_agent})
        video_id = douyin_id(final)
    if not video_id:
        raise ParseError('unsupported')
    # 优先请求更快的 iesdouyin 分享页，失败或返回空壳后再回退 amemv 接口与重试，显著降低常态延迟。
    last_error = None
    for attempt in range(2):
        try:
            item = _douyin_share_page(video_id, no_cache=bool(attempt))
            if item:
                return douyin_item_info(item, video_id)
            last_error = None
        except Exception as error:
            if isinstance(error, ParseError) and error.code in ('blocked', 'size', 'login'):
                raise
            last_error = error
        if attempt == 0:
            try:
                data, _, _ = read_public(f'https://api5-normal-c-hl.amemv.com/aweme/v1/feed/?aweme_id={video_id}&aid=1128',
                                         4 * 1024 * 1024, 'application/json', {'User-Agent': mobile_agent})
                item = find_douyin_item(json.loads(data), video_id)
                if item:
                    return douyin_item_info(item, video_id)
            except Exception as error:
                if isinstance(error, ParseError) and error.code in ('blocked', 'size', 'login'):
                    raise
                last_error = last_error or error
    raise ParseError(error_code(last_error) if last_error else 'upstream_empty')


class QuietLogger:
    def debug(self, *_):
        pass

    def warning(self, *_):
        pass

    def error(self, *_):
        pass


bid_alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'


def bid_to_mid(bid):
    """微博短链 ID（bid）与数字 ID（mid）互转；同一帖子两种写法都要能取图。"""
    if not isinstance(bid, str) or not re.fullmatch(r'[0-9A-Za-z]{4,16}', bid):
        return None
    size = len(bid) % 4 or 4
    groups = [bid[:size]] + [bid[index:index + 4] for index in range(size, len(bid), 4)]
    result = []
    for position, group in enumerate(groups):
        value = 0
        for char in group:
            if char not in bid_alphabet:
                return None
            value = value * 62 + bid_alphabet.index(char)
        result.append(str(value) if position == 0 else str(value).rjust(7, '0'))
    return ''.join(result)


def mid_to_bid(mid):
    if not isinstance(mid, str) or not re.fullmatch(r'\d{10,20}', mid):
        return None
    size = len(mid) % 7 or 7
    groups = [mid[:size]] + [mid[index:index + 7] for index in range(size, len(mid), 7)]
    result = []
    for position, group in enumerate(groups):
        value = int(group)
        encoded = ''
        while value:
            encoded = bid_alphabet[value % 62] + encoded
            value //= 62
        result.append(encoded if position == 0 else encoded.rjust(4, '0'))
    return ''.join(result)


weibo_hosts = ('weibo.com', 'weibo.cn', 'm.weibo.cn')


def weibo_mid(url):
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if not any(host == item or host.endswith('.' + item) for item in weibo_hosts):
        return None
    path = unquote(parsed.path)
    candidates = re.findall(r'/(?:detail|status|statuses)/([0-9A-Za-z]{6,20})', path)
    candidates += re.findall(r'^/(?:\d+|u/\d+)/([0-9A-Za-z]{6,20})/?$', path)
    candidates += [value for value in parse_qs(parsed.query).get('id', []) if re.fullmatch(r'[0-9A-Za-z]{6,20}', value)]
    for value in candidates:
        if value.isdigit():
            return value
        converted = bid_to_mid(value)
        if converted:
            return converted
    return None


weibo_session = None


def weibo_opener(cookie_file=''):
    """微博对未登录访客返回 432/登录页，先用 passport 访客票据换取 SUB Cookie 再读接口。"""
    global weibo_session
    if weibo_session is not None:
        return weibo_session
    jar = CookieJar()
    path = Path(cookie_file) if cookie_file else None
    if path and path.is_file() and not path.is_symlink():
        try:
            for cookie in metadata_cookies(path):
                jar.set_cookie(cookie)
        except (OSError, ValueError):
            pass
    opener = build_opener(ProxyHandler({}), SafeRedirect(), HTTPCookieProcessor(jar))
    # m.weibo.cn 只认 .weibo.cn 上的访客票据；仅补缺失的域，不覆盖用户已登录的 Cookie。
    if not any(cookie.name == 'SUB' and 'weibo.cn' in cookie.domain for cookie in jar):
        try:
            fingerprint = json.dumps({'os': '1', 'browser': 'Chrome130,0,0,0', 'fonts': 'undefined',
                                      'screenInfo': '1920*1080*24', 'plugins': ''}, separators=(',', ':'))
            request = Request(safe_url('https://passport.weibo.com/visitor/genvisitor'),
                              data=urlencode({'cb': 'gen_callback', 'fp': fingerprint}).encode(),
                              headers={'User-Agent': mobile_agent, 'Referer': 'https://weibo.com/'})
            with opener.open(request, timeout=15) as response:
                raw = response.read(64 * 1024).decode('utf-8', 'replace')
            tid = json.loads(raw[raw.index('(') + 1:raw.rindex(')')])['data']['tid']
            query = urlencode({'a': 'incarnate', 't': tid, 'w': 3, 'c': 100, 'gc': '',
                               'cb': 'cross_domain', 'from': 'weibo', '_rand': random.random()})
            request = Request(safe_url('https://passport.weibo.com/visitor/visitor?' + query),
                              headers={'User-Agent': mobile_agent, 'Referer': 'https://weibo.com/'})
            with opener.open(request, timeout=15) as response:
                raw = response.read(64 * 1024).decode('utf-8', 'replace')
            payload = json.loads(raw[raw.index('(') + 1:raw.rindex(')')]).get('data') or {}
            existing = {(cookie.name, cookie.domain) for cookie in jar}
            for domain in ('.weibo.com', '.weibo.cn'):
                for name, value in (('SUB', payload.get('sub')), ('SUBP', payload.get('subp'))):
                    if value and (name, domain) not in existing:
                        jar.set_cookie(Cookie(0, name, value, None, False, domain, True, False, '/', True, False, None, False, None, None, {}))
        except (OSError, ValueError, KeyError, TypeError):
            pass
    weibo_session = opener
    return opener


def weibo_json(opener, url):
    desktop = (urlparse(url).hostname or '') == 'weibo.com'
    request = Request(safe_url(url), headers={'User-Agent': agent if desktop else mobile_agent, 'Referer': 'https://weibo.com/' if desktop else 'https://m.weibo.cn/',
                                              'X-Requested-With': 'XMLHttpRequest', 'MWeibo-Pwa': '1'})
    with opener.open(request, timeout=15) as response:
        safe_url(response.url)
        data = response.read(4 * 1024 * 1024 + 1)
    if len(data) > 4 * 1024 * 1024:
        raise ParseError('size')
    return json.loads(data.decode('utf-8', 'replace'))


weibo_text = re.compile(r'<[^>]+>')


def _weibo_status_has_video(status):
    """检测微博条目是否包含视频内容（区分纯图文/实况图与视频帖）。"""
    if not isinstance(status, dict):
        return False
    page_info = status.get('page_info')
    if isinstance(page_info, dict):
        page_type = str(page_info.get('type') or page_info.get('object_type') or '').lower()
        if page_type in ('video', 'story'):
            return True
        media_info = page_info.get('media_info')
        if isinstance(media_info, dict) and any(
            isinstance(media_info.get(k), str) and media_info.get(k).startswith(('http://', 'https://', '//'))
            for k in ('mp4_720p_mp4', 'mp4_hd_mp4', 'mp4_sd_url', 'stream_url_hd', 'stream_url', 'h5_url')
        ):
            return True
        urls = page_info.get('urls')
        if isinstance(urls, dict) and any(
            isinstance(v, str) and v.startswith(('http://', 'https://', '//'))
            for v in urls.values()
        ):
            return True
    mix = status.get('mix_media_info')
    if isinstance(mix, dict):
        for item in (mix.get('items') or []):
            if isinstance(item, dict) and str(item.get('type') or '').lower() == 'video':
                return True
    return False


def weibo_post(url, cookie_file=''):
    """返回公开微博的文案与全部原图；自带图文页（微博的图片不在 yt-dlp 结果里）。"""
    mid = weibo_mid(url)
    if not mid:
        # t.cn 短链先跟随跳转后再识别
        if (urlparse(url).hostname or '').lower() != 't.cn':
            return None
        try:
            _, _, final = read_public(url, 512 * 1024, 'text/html')
        except Exception:
            return None
        mid = weibo_mid(final)
        if not mid:
            return None
    status = None
    session = weibo_opener(cookie_file)
    for endpoint in ('https://m.weibo.cn/statuses/show?id=', 'https://weibo.com/ajax/statuses/show?id='):
        try:
            body = weibo_json(session, endpoint + mid)
        except ParseError as error:
            if error.code == 'blocked':
                raise
            continue
        except (OSError, ValueError, TypeError):
            continue
        if isinstance(body, dict):
            candidate = body.get('data') if body.get('ok') == 1 else body if isinstance(body.get('user'), dict) else None
            if isinstance(candidate, dict) and candidate:
                status = candidate
                break
    if not status:
        return None
    for _ in range(3):
        if status.get('pics') or (status.get('pic_infos') and status.get('pic_ids')) or _weibo_status_has_video(status):
            break
        original = status.get('retweeted_status')
        if not isinstance(original, dict) or not original:
            break
        status = original
    images = []
    pictures = status.get('pics') or [(status.get('pic_infos') or {}).get(key) for key in (status.get('pic_ids') or [])]
    for picture in pictures[:20]:
        if not isinstance(picture, dict):
            continue
        source = picture.get('large') or picture.get('original') or {}
        link = source.get('url') or picture.get('url')
        if isinstance(link, str) and link.startswith(('http://', 'https://', '//')):
            images.append(weibo_size_prefix.sub(r'\1large/', link))
    text = clean(weibo_text.sub(' ', html.unescape(status.get('text') or '')), 1000)
    user = status.get('user') or {}
    author = clean(user.get('screen_name'), 100)
    avatars = list(dict.fromkeys(value for value in [user.get('avatar_hd'), user.get('avatar_large'), user.get('profile_image_url')]
                                if isinstance(value, str) and value.startswith(('http://', 'https://', '//'))))
    published = ''
    try:
        created = parsedate_to_datetime(status.get('created_at') or '')
        published = published_text(created.timestamp())
    except (TypeError, ValueError):
        published = ''
    return {'title': text[:200], 'description': text, 'author': author, 'images': images,
            'avatar': avatars[0] if avatars else '', 'avatar_candidates': avatars,
            'published': published, 'has_video': _weibo_status_has_video(status)}


def image_size(data):
    """Best-effort pixel size from JPEG/PNG/WebP headers; (0, 0) when unknown."""
    try:
        if data[:2] == b'\xff\xd8':
            index = 2
            while index < len(data) - 9:
                if data[index] != 0xFF:
                    index += 1
                    continue
                marker = data[index + 1]
                if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                    return int.from_bytes(data[index + 7:index + 9], 'big'), int.from_bytes(data[index + 5:index + 7], 'big')
                if marker in (0xD8, 0xD9):
                    index += 2
                    continue
                index += 2 + int.from_bytes(data[index + 2:index + 4], 'big')
            return 0, 0
        if data[:8] == b'\x89PNG\r\n\x1a\n':
            return int.from_bytes(data[16:20], 'big'), int.from_bytes(data[20:24], 'big')
        if data[:6] in (b'GIF87a', b'GIF89a'):
            return int.from_bytes(data[6:8], 'little'), int.from_bytes(data[8:10], 'little')
        if data[:4] == b'RIFF' and data[8:12] == b'WEBP':
            chunk = data[12:16]
            if chunk == b'VP8 ':
                return int.from_bytes(data[26:28], 'little') & 0x3FFF, int.from_bytes(data[28:30], 'little') & 0x3FFF
            if chunk == b'VP8L':
                bits = int.from_bytes(data[21:25], 'little')
                return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
            if chunk == b'VP8X':
                return int.from_bytes(data[24:27], 'little') + 1, int.from_bytes(data[27:30], 'little') + 1
    except (IndexError, ValueError):
        pass
    return 0, 0


weibo_size_prefix = re.compile(r'(sinaimg\.cn/)(?:orj360|orj480|orj1080|orj1440|thumb150|thumb180|thumb300|thumb600|mw690|mw1024|mw2000|bmiddle|small|square|crop\.[\d.]+)/')


def image_variants(url, platform):
    """Original-quality URL candidates first. Every CDN style suffix on 小红书 is a re-compressed
    derivative, and 微博 thumbnails use short-lived prefixes; both need the large original."""
    if not isinstance(url, str) or not url or len(url) > 8192:
        return []
    if url.startswith('//'):
        url = 'https:' + url
    if urlparse(url).scheme not in ('http', 'https'):
        return []
    if platform == 'weibo':
        upgraded = weibo_size_prefix.sub(r'\1large/', url)
        # 微博的 large 就是上传原图（更高前缀返回同一文件），一次请求即可。
        return [upgraded]
    if platform == 'xiaohongshu':
        base = url.split('!')[0]
        candidates = [base]
        match = re.search(r'/([0-9a-z]{16,})(?:[!?]|$)', base)
        if match:
            candidates.append('https://ci.xiaohongshu.com/%s?imageView2/2/w/1440/format/jpg' % match.group(1))
        candidates.append(url)
        return candidates
    return [url]


def image_label(url, platform):
    """同一相册里按「图片规格」跳过已确认失效的候选，避免 20 张图重复试错。"""
    if platform == 'xiaohongshu':
        if '!' in url:
            return 'derivative'
        return 'ci' if (urlparse(url).hostname or '').endswith('xiaohongshu.com') else 'original'
    return 'large' if platform == 'weibo' else ''


def image_headers(url):
    """微博图片校验 Referer，缺失时返回 403；小红书图床同理。"""
    host = (urlparse(url).hostname or '').lower()
    if host.endswith('sinaimg.cn') or host.endswith('weibo.com') or host.endswith('weibo.cn'):
        return {'Referer': 'https://weibo.com/'}
    if host.endswith('xhscdn.com') or host.endswith('xiaohongshu.com'):
        return {'Referer': 'https://www.xiaohongshu.com/'}
    if host == 'hdslb.com' or host.endswith('.hdslb.com'):
        return {'Referer': 'https://www.bilibili.com/'}
    return {}


def transcode_webp(path):
    """QQ 转码 webp 时会掉到很低的画质，先在本地转成高质量 JPEG 再发送。"""
    target = path.with_suffix('.jpg')
    try:
        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-i', str(path), '-q:v', '2',
                        '-map_metadata', '-1', str(target)], capture_output=True, timeout=60, check=True)
        if target.is_file() and target.stat().st_size:
            path.unlink()
            return target
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        if target.exists():
            target.unlink()
    except OSError:
        pass
    return path


def image_identity(url, platform=''):
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if platform == 'bilibili' and (host == 'hdslb.com' or host.endswith('.hdslb.com')):
        return ('bilibili', parsed.path.split('@', 1)[0])
    if platform == 'douyin' and any(host == root or host.endswith('.' + root) for root in ('douyinpic.com', 'byteimg.com', 'pstatp.com')):
        # Different CDN nodes, signatures and thumbnail templates can refer to the same photo.
        return ('douyin', unquote(parsed.path).split('~', 1)[0])
    if platform == 'xiaohongshu' or host.endswith('.xhscdn.com') or host == 'ci.xiaohongshu.com':
        # CDN 域名、签名路径、查询参数与样式后缀都会变化，素材 ID 才代表同一张原图。
        asset = unquote(parsed.path).split('!')[0].rstrip('/').rsplit('/', 1)[-1]
        return ('xiaohongshu', re.sub(r'\.(?:jpe?g|png|webp)$', '', asset, flags=re.I))
    return ('url', url)


def album_image_groups(info, platform=''):
    if isinstance(info, dict) and isinstance(info.get('image_groups'), list):
        sources = info['image_groups']
    elif isinstance(info, dict):
        sources = [item.get('url') if isinstance(item, dict) else item for item in (info.get('thumbnails') or [])]
        if info.get('thumbnail'):
            sources.append(info['thumbnail'])
    else:
        sources = list(info or [])
    groups, seen = [], {}
    for source in sources[:40]:
        candidates = source if isinstance(source, list) else [source]
        urls = ['https:' + url if url.startswith('//') else url for url in candidates[:12]
                if isinstance(url, str) and 0 < len(url) <= 8192]
        if not urls:
            continue
        identities = [image_identity(url, platform) for url in urls]
        group = next((seen[key] for key in identities if key in seen), None)
        if group is None:
            group = []
            groups.append(group)
        for key, url in zip(identities, urls):
            seen[key] = group
            if url not in group:
                group.append(url)
    return groups


def download_images(info, directory, max_bytes=MAX_LINK_MEDIA_BYTES, platform=''):
    images, total, failed = [], 0, set()
    for sources in album_image_groups(info, platform):
        try:
            remaining = max_bytes - total
            if remaining <= 0:
                raise ParseError('size')
            # Keep the sharpest reachable variant: take the original when the CDN serves it.
            chosen = None
            candidates = dict.fromkeys(candidate for url in sources for candidate in image_variants(url, platform)[:3])
            for candidate in candidates:
                label = image_label(candidate, platform)
                if label and label in failed:
                    continue
                try:
                    data, _, _ = read_public(candidate, remaining, 'image/*', image_headers(candidate))
                except ParseError as error:
                    if error.code in ('size', 'blocked'):
                        raise
                    if label:
                        failed.add(label)
                    continue
                except Exception:
                    if label:
                        failed.add(label)
                    continue
                width, height = image_size(data)
                if chosen is None or width * height > chosen[1]:
                    chosen = (data, width * height)
                if min(width, height) >= 1000:
                    break
            if chosen is None:
                continue
            data = chosen[0]
            ext = 'jpg' if data.startswith(b'\xff\xd8\xff') else 'png' if data.startswith(b'\x89PNG\r\n\x1a\n') else 'webp' if data[:4] == b'RIFF' and data[8:12] == b'WEBP' else None
            if not ext:
                continue
            if total + len(data) > max_bytes:
                raise ParseError('size')
            name = 'image-%d.%s' % (len(images), ext)
            path = directory / name
            path.write_bytes(data)
            if ext == 'webp':
                path = transcode_webp(path)
                name = path.name
            if total + path.stat().st_size > max_bytes:
                path.unlink(missing_ok=True)
                raise ParseError('size')
            images.append(name)
            total += path.stat().st_size
        except ParseError as error:
            if error.code in ('size', 'blocked'):
                raise
        except Exception:
            continue
        if len(images) >= MAX_LINK_IMAGES:
            break
    return images


TWITTER_BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA'
TWITTER_MIRRORS = ('fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com', 'twittpr.com', 'girlcockx.com', 'xcancel.com')


def _js_base36(number):
    """Fallback matching JS Number(number).toString(36) when yt_dlp.jsinterp is unavailable."""
    digits = '0123456789abcdefghijklmnopqrstuvwxyz'
    if not math.isfinite(number) or number < 0:
        return ''
    if number == 0:
        return '0'
    delta = 0.5 * math.ulp(number)
    integer = int(number)
    frac = number - integer
    int_digits = []
    if integer == 0:
        int_digits.append(0)
    else:
        q = integer
        while q > 0:
            int_digits.append(q % 36)
            q //= 36
        int_digits.reverse()
    if frac <= delta:
        return ''.join(digits[d] for d in int_digits)
    frac_digits = []
    while True:
        frac *= 36
        delta *= 36
        d = int(frac)
        frac -= d
        if frac <= delta or 1 - frac <= delta:
            if frac >= 0.5:
                d += 1
            frac_digits.append(d)
            break
        frac_digits.append(d)
        if len(frac_digits) > 32:
            break
    carry = 0
    for idx in range(len(frac_digits) - 1, -1, -1):
        val = frac_digits[idx] + carry
        carry, frac_digits[idx] = divmod(val, 36)
    if carry:
        for idx in range(len(int_digits) - 1, -1, -1):
            val = int_digits[idx] + carry
            carry, int_digits[idx] = divmod(val, 36)
        if carry:
            int_digits.insert(0, carry)
    return ''.join(digits[d] for d in int_digits) + '.' + ''.join(digits[d] for d in frac_digits)


def twitter_token(tweet_id):
    value = (int(tweet_id) / 1e15) * math.pi
    try:
        from yt_dlp.jsinterp import js_number_to_string
        text = js_number_to_string(value, 36)
    except ImportError:
        text = _js_base36(value)
    return text.translate(str.maketrans('', '', '0.'))


def _twitter_timestamp(value):
    if not value:
        return None
    try:
        from yt_dlp.utils import unified_timestamp
        ts = unified_timestamp(value)
        if ts is not None:
            return ts
    except ImportError:
        pass
    text = str(value).strip()
    try:
        return int(datetime.fromisoformat(text.replace('Z', '+00:00')).timestamp())
    except ValueError:
        pass
    try:
        return int(parsedate_to_datetime(text).timestamp())
    except (TypeError, ValueError):
        return None


def _expand_tco_url(url):
    for _ in range(3):
        target = urlparse(safe_url(url))
        if (target.hostname or '').lower().removeprefix('www.') != 't.co':
            return url
        data, _, final_url = read_public(url, 2 * 1024 * 1024, 'text/html')
        if final_url and (urlparse(safe_url(final_url)).hostname or '').lower().removeprefix('www.') != 't.co':
            url = final_url
            continue
        body = data.decode('utf-8', errors='replace')
        next_url = None
        for pattern in (
            r'<meta\b[^>]*http-equiv\s*=\s*["\']?refresh["\']?[^>]*content\s*=\s*["\'][^"\']*?\burl\s*=\s*([^"\'>\s]+)',
            r'<meta\b[^>]*content\s*=\s*["\'][^"\']*?\burl\s*=\s*([^"\'>\s]+)[^>]*http-equiv\s*=\s*["\']?refresh["\']?',
            r'location\.replace\(\s*["\']([^"\']+)["\']\s*\)',
            r'<title>\s*(https?://[^<\s]+)\s*</title>',
        ):
            found = re.search(pattern, body, re.I)
            if found:
                candidate = html.unescape(found.group(1)).replace('\\/', '/').strip()
                if candidate.startswith(('http://', 'https://')):
                    next_url = safe_url(candidate)
                    break
        if not next_url or next_url == url:
            break
        url = next_url
    return url


def _twitter_cookie_tokens():
    tokens = {}
    for handler in getattr(opener, 'handlers', ()):
        jar = getattr(handler, 'cookiejar', None)
        if not jar:
            continue
        for cookie in jar:
            domain = (cookie.domain or '').lstrip('.').lower()
            if domain in ('x.com', 'twitter.com') or domain.endswith(('.x.com', '.twitter.com')):
                if cookie.name in ('auth_token', 'ct0') and cookie.value:
                    tokens[cookie.name] = cookie.value
    return tokens


def _twitter_syndication_payload(tweet_id):
    token = twitter_token(tweet_id)
    last_error = None
    for query in ({'id': tweet_id, 'token': token, 'lang': 'en'}, {'id': tweet_id, 'token': token}):
        try:
            data, _, _ = read_public('https://cdn.syndication.twimg.com/tweet-result?' + urlencode(query),
                                     2 * 1024 * 1024, 'application/json', {'User-Agent': 'Googlebot'})
            payload = json.loads(data)
        except ParseError as error:
            if error.code == 'blocked':
                raise
            last_error = error
            break
        except Exception as error:
            last_error = error
            continue
        if isinstance(payload, dict):
            if payload.get('id_str') and payload.get('id_str') != tweet_id:
                raise ParseError('unavailable')
            if payload.get('id_str') == tweet_id and payload.get('__typename') != 'TweetTombstone':
                return payload, None
    return None, last_error


def _twitter_graphql_tweet(tweet_id):
    cookies = _twitter_cookie_tokens()
    headers = {'Authorization': f'Bearer {TWITTER_BEARER}'}
    if cookies.get('auth_token') and cookies.get('ct0'):
        headers.update({'x-csrf-token': cookies['ct0'], 'x-twitter-auth-type': 'OAuth2Session'})
    else:
        guest_token = ''
        for activate_url in ('https://api.x.com/1.1/guest/activate.json', 'https://api.twitter.com/1.1/guest/activate.json'):
            try:
                data, _, _ = read_public(activate_url, 256 * 1024, 'application/json',
                                         {'Authorization': f'Bearer {TWITTER_BEARER}'}, data=b'', method='POST')
                guest_token = (json.loads(data) or {}).get('guest_token') or ''
                if guest_token:
                    break
            except ParseError as error:
                if error.code == 'blocked':
                    raise
            except Exception:
                continue
        if not guest_token:
            return None
        headers['x-guest-token'] = guest_token
    variables = json.dumps({'tweetId': tweet_id, 'withCommunity': False, 'includePromotedContent': False, 'withVoice': False}, separators=(',', ':'))
    features = json.dumps({
        'creator_subscriptions_tweet_preview_api_enabled': True,
        'communities_web_enable_tweet_community_results_fetch': True,
        'c9s_tweet_anatomy_moderator_badge_enabled': True,
        'articles_preview_enabled': True,
        'responsive_web_edit_tweet_api_enabled': True,
        'graphql_is_translatable_rweb_tweet_is_translatable_enabled': True,
        'view_counts_everywhere_api_enabled': True,
        'longform_notetweets_consumption_enabled': True,
        'responsive_web_twitter_article_tweet_consumption_enabled': True,
        'tweet_awards_web_tipping_enabled': False,
        'creator_subscriptions_quote_tweet_preview_api_enabled': False,
        'freedom_of_speech_not_reach_fetch_enabled': True,
        'standardized_nudges_misinfo': True,
        'tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled': True,
        'rweb_video_timestamps_enabled': True,
        'longform_notetweets_rich_text_read_enabled': True,
        'longform_notetweets_inline_media_enabled': True,
        'responsive_web_enhance_cards_enabled': False,
        'responsive_web_graphql_exclude_directive_enabled': True,
        'verified_phone_label_enabled': False,
        'responsive_web_graphql_skip_user_profile_image_extensions_enabled': False,
        'responsive_web_graphql_timeline_navigation_enabled': True,
    }, separators=(',', ':'))
    field_toggles = json.dumps({'withArticleRichContentState': True, 'withArticlePlainText': False, 'withGrokAnalyze': False, 'withDisallowedReplyControls': False}, separators=(',', ':'))
    params = urlencode({'variables': variables, 'features': features, 'fieldToggles': field_toggles})
    for host in ('api.x.com', 'api.twitter.com'):
        try:
            data, _, _ = read_public(f'https://{host}/graphql/0hWvDhmW8YQ-S_ib3azIrw/TweetResultByRestId?{params}',
                                     2 * 1024 * 1024, 'application/json', headers)
            body = json.loads(data)
        except ParseError as error:
            if error.code == 'blocked':
                raise
            continue
        except Exception:
            continue
        node = (((body.get('data') or {}).get('tweetResult') or {}).get('result')) if isinstance(body, dict) else None
        if isinstance(node, dict) and node.get('__typename') == 'TweetWithVisibilityResults':
            node = node.get('tweet')
        if not isinstance(node, dict) or node.get('__typename') in ('TweetTombstone', 'TweetUnavailable'):
            continue
        legacy = node.get('legacy') or {}
        if str(node.get('rest_id') or legacy.get('id_str') or '') != tweet_id:
            continue
        user_node = ((node.get('core') or {}).get('user_results') or {}).get('result') or {}
        user_legacy = user_node.get('legacy') or {}
        user_core = user_node.get('core') or {}
        user_avatar = (user_node.get('avatar') or {}).get('image_url') or user_legacy.get('profile_image_url_https') or user_legacy.get('profile_image_url')
        note_text = (((node.get('note_tweet') or {}).get('note_tweet_results') or {}).get('result') or {}).get('text')
        ext_media = (legacy.get('extended_entities') or {}).get('media') or (legacy.get('entities') or {}).get('media') or []
        return {
            'id_str': tweet_id,
            'text': note_text or legacy.get('full_text') or legacy.get('text') or '',
            'entities': legacy.get('entities') or {},
            'mediaDetails': ext_media,
            'created_at': legacy.get('created_at'),
            'user': {
                'name': user_core.get('name') or user_legacy.get('name') or '',
                'screen_name': user_core.get('screen_name') or user_legacy.get('screen_name') or '',
                'profile_image_url_https': user_avatar or '',
            },
        }
    return None


def _twitter_oembed_tweet(tweet_id, screen_name=''):
    candidates = [f'https://x.com/{screen_name}/status/{tweet_id}'] if screen_name and screen_name != 'i' else []
    candidates.append(f'https://x.com/i/status/{tweet_id}')
    payload = None
    for candidate in candidates:
        try:
            data, _, _ = read_public('https://publish.twitter.com/oembed?' + urlencode({
                'url': candidate, 'omit_script': 'true'
            }), 512 * 1024, 'application/json')
            parsed = json.loads(data)
            if isinstance(parsed, dict) and parsed.get('html'):
                payload = parsed
                break
        except ParseError as error:
            if error.code == 'blocked':
                raise
        except Exception:
            continue
    if not isinstance(payload, dict):
        return None
    canonical = str(payload.get('url') or '')
    if not re.search(rf'/status(?:es)?/{re.escape(tweet_id)}(?:$|[/?#])', canonical):
        return None
    raw_html = str(payload.get('html') or '')
    para = re.search(r'<p\b[^>]*>(.*?)</p>', raw_html, re.S | re.I)
    if not para:
        return None
    text = re.sub(r'<br\s*/?>', '\n', para.group(1), flags=re.I)
    text = re.sub(r'<[^>]+>', '', text)
    text = clean(text, 1000)
    if not text:
        return None
    return {
        'id_str': tweet_id,
        'text': text,
        'entities': {},
        'mediaDetails': [],
        'user': {'name': payload.get('author_name') or ''},
    }


def twitter_info(url, allow_video=True):
    url = _expand_tco_url(url)
    target = urlparse(safe_url(url))
    host = (target.hostname or '').lower()
    stripped = host.removeprefix('www.').removeprefix('mobile.').removeprefix('m.')
    stripped_mirror = re.sub(r'^(?:www|m|mobile|d|g)\.', '', host)
    if stripped not in ('x.com', 'twitter.com') and stripped_mirror not in TWITTER_MIRRORS:
        raise ParseError('unsupported')
    match = re.fullmatch(r'/(?:([^/]+)/status(?:es)?|i(?:/web)?/status)/(\d{1,25})(?:/(?:photo|video)/(\d+))?(?:/(?:quotes|retweets|likes|analytics|replies|history))?/?', target.path)
    if not match:
        raise ParseError('unsupported')
    screen_name, tweet_id, selected = match.groups()
    payload, syndication_error = _twitter_syndication_payload(tweet_id)
    if payload is None:
        payload = _twitter_graphql_tweet(tweet_id) or _twitter_oembed_tweet(tweet_id, screen_name or '')
    if not isinstance(payload, dict) or payload.get('id_str') != tweet_id:
        if syndication_error is not None:
            code = error_code(syndication_error)
            if code in ('network', 'timeout', 'login'):
                raise ParseError(code)
        raise ParseError('unavailable')
    media = payload.get('mediaDetails') or [{'type': 'photo', 'media_url_https': item.get('url')} for item in payload.get('photos', []) if isinstance(item, dict)]
    media = [item for item in media if isinstance(item, dict)]
    if selected:
        index = int(selected) - 1
        if not 0 <= index < len(media):
            raise ParseError('unavailable')
        media = [media[index]]
    def cdn(value):
        parsed = urlparse(value or '')
        return value if parsed.scheme == 'https' and parsed.hostname in ('pbs.twimg.com', 'video.twimg.com') and not parsed.username and not parsed.password else ''
    photos = []
    for item in media:
        if item.get('type') != 'photo':
            continue
        source = cdn(item.get('media_url_https') or item.get('media_url'))
        if source:
            parsed = urlparse(source)
            query = parse_qs(parsed.query)
            query['name'] = ['orig']
            photos.append(parsed._replace(query=urlencode(query, doseq=True)).geturl())
    video = next((item for item in media if item.get('type') in ('video', 'animated_gif')), None)
    formats, duration = [], 0
    if video and allow_video:
        detail = video.get('video_info') or {}
        duration = positive(detail.get('duration_millis') or video.get('duration_millis')) / 1000
        for index, variant in enumerate(detail.get('variants') or []):
            source = cdn(variant.get('url'))
            if not source or variant.get('content_type') != 'video/mp4':
                continue
            dimensions = re.search(r'/(\d+)x(\d+)/', urlparse(source).path)
            width, height = map(int, dimensions.groups()) if dimensions else (0, 0)
            formats.append({'format_id': 'twitter-%d' % index, 'url': source, 'ext': 'mp4', 'width': width, 'height': height,
                            'tbr': positive(variant.get('bitrate')) / 1000, 'vcodec': 'avc1', 'acodec': 'aac'})
        if not formats:
            raise ParseError('format')
    user = payload.get('user') or {}
    note_text = (((payload.get('note_tweet') or {}).get('note_tweet_results') or {}).get('result') or {}).get('text')
    raw_text = str(note_text or payload.get('text') or payload.get('full_text') or '')
    for item in ((payload.get('entities') or {}).get('media') or []):
        short = item.get('url') if isinstance(item, dict) else ''
        if isinstance(short, str) and short.startswith('https://t.co/'):
            raw_text = raw_text.replace(short, '')
    text = clean(raw_text, 1000)
    avatar = cdn(user.get('profile_image_url_https') or user.get('profile_image_url'))
    avatar_candidates = [re.sub(r'_normal(\.[a-z0-9]+)$', r'_400x400\1', avatar), avatar] if avatar else []
    return {'id': tweet_id, 'title': text[:200] or 'X / Twitter 推文', 'description': text,
            'uploader': clean(user.get('name') or user.get('screen_name'), 100),
            'avatar': avatar, 'avatar_candidates': list(dict.fromkeys(avatar_candidates)),
            'timestamp': _twitter_timestamp(payload.get('created_at')), 'formats': formats, 'duration': duration,
            'image_groups': [[photo] for photo in photos[:MAX_LINK_IMAGES]], 'is_album': bool(photos) and not formats,
            'has_video': bool(video), 'thumbnail': cdn((video or {}).get('media_url_https')) or next(iter(photos), '')}


def positive(value):
    return value if isinstance(value, (int, float)) and math.isfinite(value) and value > 0 else 0


def estimated_size(fmt, duration):
    return positive(fmt.get('filesize')) or positive(fmt.get('filesize_approx')) or positive(fmt.get('tbr')) * duration * 1000 / 8


def is_bilibili_pcdn_url(url):
    """识别 B 站常见限速 PCDN / 第三方边缘节点或非标准端口地址。"""
    if not isinstance(url, str) or not url:
        return True
    parsed = urlparse('https:' + url if url.startswith('//') else url)
    host = (parsed.hostname or '').lower()
    if not host or parsed.port not in (None, 80, 443):
        return True
    if any(token in host for token in ('mcdn.bilivideo', 'szbdyd.com', 'mountaintoys.cn', 'pcdn')):
        return True
    return False


def rank_bilibili_cdn_urls(urls):
    """按官方镜像优先、PCDN 兜底的顺序排列 B 站媒体地址，同时过滤非法协议/端口。"""
    ranked = []
    seen = set()
    for raw in urls:
        if not isinstance(raw, str) or not raw:
            continue
        url = 'https:' + raw if raw.startswith('//') else raw
        if url in seen:
            continue
        try:
            safe_url(url)
        except ParseError:
            continue
        seen.add(url)
        host = (urlparse(url).hostname or '').lower()
        if is_bilibili_pcdn_url(url):
            tier = 3
        elif host.startswith(('upos-', 'cn-')) and host.endswith('.bilivideo.com'):
            tier = 0
        elif host.endswith(('.bilivideo.com', '.akamaized.net', '.hdslb.com')):
            tier = 1
        else:
            tier = 2
        ranked.append((tier, len(ranked), url))
    ranked.sort(key=lambda item: (item[0], item[1]))
    return [item[2] for item in ranked]


def select_video_format(info, max_bytes):
    """Budget the video AND audio before yt-dlp invokes its merger.
    优先选择可直接 -c copy 的 H.264 + AAC 组合，避免在低核数主机上触发 libx264 软转码。"""
    formats = info.get('formats') or []
    duration = positive(info.get('duration'))
    audio = [fmt for fmt in formats if fmt.get('vcodec') == 'none' and fmt.get('acodec') != 'none']
    candidates = []
    over_resolution = over_budget = False
    for video in formats:
        if video.get('vcodec') == 'none':
            continue
        dimensions = [positive(video.get(key)) for key in ('width', 'height') if positive(video.get(key))]
        if dimensions and min(dimensions) > 720:
            over_resolution = True
            continue
        tracks = audio if video.get('acodec') == 'none' else [None]
        for sound in tracks:
            parts = [video] + ([sound] if sound else [])
            ids = [fmt.get('format_id') for fmt in parts]
            if not all(isinstance(value, str) and re.fullmatch(r'[\w.-]+', value) for value in ids):
                continue
            sizes = [estimated_size(fmt, duration) for fmt in parts]
            if all(sizes) and sum(sizes) > max_bytes * 0.94:
                over_budget = True
                continue
            codec = str(video.get('vcodec') or '').lower()
            acodec = str((sound or video).get('acodec') or '').lower()
            height = positive(video.get('height'))
            is_h264 = codec.startswith(('avc', 'h264'))
            # 只要存在 >=480p（或未标高度）的 H.264，优先于 HEVC/AV1 以免触发 2 核软转码。
            prefer_h264 = is_h264 and (height >= 480 or not height)
            is_aac = (not sound and acodec in ('', 'none')) or acodec.startswith(('mp4a', 'aac'))
            non_pcdn = not is_bilibili_pcdn_url(video.get('url')) if video.get('url') else True
            score = (prefer_h264, is_aac, height, is_h264, non_pcdn, positive(video.get('tbr')), positive((sound or {}).get('abr')))
            candidates.append((score, '+'.join(ids)))
    if candidates:
        return max(candidates)[1]
    if formats and all(fmt.get('format_id') for fmt in formats):
        if over_budget:
            raise ParseError('size')
        raise ParseError('resolution' if over_resolution else 'format')
    return 'bv*[height<=720][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/b[height<=720][ext=mp4]/b[height<=720]/worst'


platform_labels = {
    'bilibili': ('哔哩哔哩', '#FB7299'), 'douyin': ('抖音', '#161823'), 'kuaishou': ('快手', '#FF6B00'),
    'xiaohongshu': ('小红书', '#FF2442'), 'weibo': ('微博', '#E6162D'), 'youtube': ('YouTube', '#FF0000'),
    'tiktok': ('TikTok', '#161823'), 'twitter': ('X', '#111111'), 'instagram': ('Instagram', '#C13584'),
    'facebook': ('Facebook', '#1877F2'), 'reddit': ('Reddit', '#FF4500'), 'acfun': ('AcFun', '#FD4C5D'),
    'zhihu': ('知乎', '#0066FF'), 'tieba': ('百度贴吧', '#3385FF'), 'wechat': ('微信公众号', '#07C160'),
    'netease': ('网易云音乐', '#D43C33'),
}

icon_dir = Path(__file__).resolve().parent / 'platform-icons'
card_font_paths = ('/usr/share/fonts/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
                   '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc', '/System/Library/Fonts/Hiragino Sans GB.ttc',
                   '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')


@lru_cache(maxsize=64)
def card_font(size, bold=False):
    from PIL import ImageFont
    paths = [path.replace('Regular', 'Bold') for path in card_font_paths] if bold else list(card_font_paths)
    for path in paths:
        if not os.path.isfile(path):
            continue
        for index in (2, 0):
            try:
                return ImageFont.truetype(path, size, index=index)
            except (OSError, ValueError):
                continue
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    try:
        return ImageFont.load_default(size)
    except TypeError:
        return ImageFont.load_default()


symbol_fonts = {}
def card_symbol_font(size):
    from PIL import ImageFont
    if size in symbol_fonts:
        return symbol_fonts[size]
    font = None
    for path in (str(Path(__file__).resolve().parent / 'fonts' / 'NotoEmoji.ttf'),
                 '/usr/share/fonts/noto/NotoEmoji-Regular.ttf', '/usr/share/fonts/truetype/noto/NotoEmoji-Regular.ttf',
                 '/usr/share/fonts/noto/NotoColorEmoji.ttf'):
        if os.path.isfile(path):
            try:
                font = ImageFont.truetype(path, size)
                break
            except OSError:
                continue
    symbol_fonts[size] = font
    return font


def text_clusters(text):
    """Keep emoji joiners, modifiers, flags and combining marks in one layout unit."""
    clusters = []
    for char in text or '':
        code = ord(char)
        extender = unicodedata.combining(char) or unicodedata.category(char) in ('Mn', 'Me') or char in ('\ufe0e', '\ufe0f', '\u200d') or 0x1F3FB <= code <= 0x1F3FF or 0xE0020 <= code <= 0xE007F
        flag_pair = 0x1F1E6 <= code <= 0x1F1FF and clusters and len(clusters[-1]) == 1 and 0x1F1E6 <= ord(clusters[-1]) <= 0x1F1FF
        if clusters and (extender or clusters[-1].endswith('\u200d') or flag_pair):
            clusters[-1] += char
        else:
            clusters.append(char)
    return clusters


@lru_cache(maxsize=8192)
def font_supports(font, text):
    missing = font.getmask('\U0010ffff')
    missing = (missing.size, bytes(missing))
    for char in text:
        if char in ('\u200d', '\ufe0e', '\ufe0f') or 0xE0020 <= ord(char) <= 0xE007F:
            continue
        glyph = font.getmask(char)
        if (glyph.size, bytes(glyph)) == missing:
            return False
    return True


@lru_cache(maxsize=8192)
def card_glyph(cluster, font):
    # Explicit emoji sequences must be shaped as a whole, even if the CJK font
    # has a text-presentation glyph for the first character (e.g. a heart).
    emoji = any(ord(c) >= 0x1F000 for c in cluster) or '\ufe0f' in cluster or '\u20e3' in cluster
    if not emoji and font_supports(font, cluster):
        return cluster, font
    fallback = card_symbol_font(font.size)
    if fallback and font_supports(fallback, cluster):
        return cluster, fallback
    if not font_supports(font, cluster) and any(0x1D400 <= ord(c) <= 0x1D7FF for c in cluster):
        # Social posts use mathematical letters and digits as decorative text.
        # Use their readable equivalents only when neither font has the glyph.
        readable = unicodedata.normalize('NFKC', cluster)
        if font_supports(font, readable):
            return readable, font
    return cluster, font


def text_runs(text, font):
    """Shape adjacent clusters in the same font together, preserving kerning."""
    runs = []
    for cluster in text_clusters(text):
        glyph, current = card_glyph(cluster, font)
        if runs and runs[-1][1] is current:
            runs[-1] = (runs[-1][0] + glyph, current)
        else:
            runs.append((glyph, current))
    return runs


def text_width(text, font):
    return sum(current.getlength(run) for run, current in text_runs(text, font))


@lru_cache(maxsize=64)
def card_baseline_offset(font):
    # A stable CJK/Latin reference keeps the existing top-based card layout,
    # without aligning each glyph (punctuation, lowercase, emoji) to its top.
    return -font.getbbox('国Ag', anchor='ls')[1]


def draw_text(draw, position, text, font, fill, anchor='lt'):
    x, y = position
    runs = text_runs(text, font)
    if anchor[0] == 'r':
        x -= sum(current.getlength(run) for run, current in runs)
    baseline = y + (font.getmetrics()[0] if anchor[1] == 'a' else card_baseline_offset(font))
    for run, current in runs:
        # Right alignment is applied once above. All font runs share the same
        # baseline, including emoji whose ascender differs from the CJK font.
        draw.text((x, baseline), run, font=current, fill=fill, anchor='ls')
        x += current.getlength(run)


def wrap_lines(text, font, max_width, max_lines):
    lines, current, overflow = [], '', False
    for char in text_clusters((text or '').strip()):
        if char in ('\r', '\n', '\r\n'):
            if len(lines) < max_lines:
                lines.append(current)
            else:
                overflow = True
            current = ''
            continue
        if current and text_width(current + char, font) > max_width:
            if len(lines) < max_lines:
                lines.append(current)
            else:
                overflow = True
            current = char
        else:
            current += char
    if current:
        if len(lines) < max_lines:
            lines.append(current)
        else:
            overflow = True
    if overflow and lines:
        last = text_clusters(lines[-1])
        while last and text_width(''.join(last) + '…', font) > max_width:
            last.pop()
        lines[-1] = ''.join(last) + '…'
    return lines


def download_asset(url, directory, name):
    """头像、封面等小图下载，失败时返回 None，不影响解析结果。"""
    if not isinstance(url, str) or not url:
        return None
    if url.startswith('//'):
        url = 'https:' + url
    candidates = ['https:' + url[5:], url] if url.startswith('http:') else [url]
    for candidate in candidates:
        try:
            data, _, _ = read_public(candidate, 12 * 1024 * 1024, 'image/*', image_headers(candidate))
            width, height = image_size(data)
            if not width or not height:
                # HTML login/error pages must not masquerade as downloaded avatars.
                continue
            (directory / name).write_bytes(data)
            return name
        except Exception:
            continue
    return None


AVATAR_CACHE_TTL_SECONDS = 6 * 3600
AVATAR_CACHE_MAX_ENTRIES = 200


def _avatar_cache_dir(directory):
    env_dir = os.environ.get('QQBOT_AVATAR_CACHE_DIR', '').strip()
    if env_dir:
        return Path(env_dir)
    return directory.parent / '.avatar-cache'


def _avatar_cache_key(url):
    normalized = ('https:' + url) if isinstance(url, str) and url.startswith('//') else str(url or '')
    return hashlib.sha256(normalized.encode('utf-8')).hexdigest() + '.img'


def _prune_avatar_cache(cache_dir, now=None, ttl=AVATAR_CACHE_TTL_SECONDS, max_entries=AVATAR_CACHE_MAX_ENTRIES):
    try:
        now = time.time() if now is None else now
        entries = []
        for item in cache_dir.iterdir():
            if not item.is_file() or not item.name.endswith('.img'):
                continue
            try:
                st = item.stat()
            except OSError:
                continue
            if now - st.st_mtime > ttl:
                item.unlink(missing_ok=True)
            else:
                entries.append((st.st_mtime, item))
        if len(entries) > max_entries:
            entries.sort(key=lambda pair: pair[0])
            for _, stale in entries[:len(entries) - max_entries]:
                stale.unlink(missing_ok=True)
    except OSError:
        pass


def download_avatar_cached(urls_to_try, directory, name='avatar.jpg', cache_dir=None, ttl=AVATAR_CACHE_TTL_SECONDS):
    """优先复用短期作者头像磁盘缓存，未命中再下载并原子回写缓存。"""
    if not urls_to_try:
        return None
    target_cache = Path(cache_dir) if cache_dir else _avatar_cache_dir(directory)
    now = time.time()
    for url in urls_to_try:
        if not isinstance(url, str) or not url:
            continue
        cached_path = target_cache / _avatar_cache_key(url)
        try:
            st = cached_path.stat()
            if st.st_size > 0 and now - st.st_mtime <= ttl:
                shutil.copyfile(cached_path, directory / name)
                return name
        except OSError:
            pass
    for url in urls_to_try:
        saved = download_asset(url, directory, name)
        if not saved:
            continue
        try:
            target_cache.mkdir(parents=True, exist_ok=True)
            tmp_path = target_cache / f'.tmp-{os.getpid()}-{random.randint(1000, 9999)}'
            shutil.copyfile(directory / saved, tmp_path)
            os.replace(tmp_path, target_cache / _avatar_cache_key(url))
            _prune_avatar_cache(target_cache, now=now, ttl=ttl)
        except OSError:
            pass
        return saved
    return None


def platform_icon(platform):
    path = icon_dir / ('%s.png' % platform)
    return path if path.is_file() else None


def bilibili_avatar(uploader_id):
    if not re.fullmatch(r'\d{1,20}', str(uploader_id or '')):
        return None
    try:
        data, _, _ = read_public('https://api.bilibili.com/x/web-interface/card?mid=%s&photo=false' % uploader_id,
                                 256 * 1024, 'application/json', {'Referer': 'https://www.bilibili.com/'})
        face = ((json.loads(data).get('data') or {}).get('card') or {}).get('face')
        return face if isinstance(face, str) and face.startswith(('http://', 'https://')) else None
    except Exception:
        return None


xhs_state = re.compile(r'window\.__INITIAL_STATE__\s*=\s*(\{.*?\})\s*</script>', re.S)


def xiaohongshu_url(url):
    host = (urlparse(url).hostname or '').lower()
    if any(host == root or host.endswith('.' + root) for root in ('xhslink.com', 'xhslink.cn')):
        _, _, final = read_public(url, 2 * 1024 * 1024, 'text/html')
        parsed = urlparse(final)
        host = (parsed.hostname or '').lower()
        if host != 'xiaohongshu.com' and not host.endswith('.xiaohongshu.com'):
            raise ParseError('unsupported')
        safe_url(final)
        if re.match(r'^/(?:login|captcha|verify)(?:/|$)', parsed.path):
            raise ParseError('login')
        # Keep xsec_token and other access parameters when expanding new short-link domains.
        return final
    return url


def xiaohongshu_note(url):
    """只读取当前笔记的结构化图片条目，不能把 urlDefault / urlPre 当作两张图。"""
    try:
        data, _, final_url = read_public(url, 2 * 1024 * 1024, 'text/html')
        match = xhs_state.search(data.decode('utf-8', 'replace'))
        if not match:
            return None
        try:
            from yt_dlp.utils import js_to_json
            state = json.loads(js_to_json(match.group(1)))
        except ImportError:
            state = json.loads(re.sub(r'(?<=[\[:,])\s*undefined(?=\s*[,}\]])', 'null', match.group(1)))
        detail = ((state.get('note') or {}).get('noteDetailMap') or {})
        note_id = urlparse(final_url or url).path.rstrip('/').rsplit('/', 1)[-1]
        note = (detail.get(note_id) or {}).get('note') or {}
        if not note or str(note.get('noteId', note_id)) != note_id:
            return None
        user = note.get('user') or {}
        groups = []
        for item in (note.get('imageList') or [])[:40]:
            if not isinstance(item, dict):
                continue
            candidates = [item.get('urlDefault'), item.get('url')]
            candidates += [variant.get('url') for variant in (item.get('infoList') or []) if isinstance(variant, dict)]
            candidates.append(item.get('urlPre'))
            urls = list(dict.fromkeys(value for value in candidates if isinstance(value, str) and value.startswith(('http://', 'https://', '//'))))
            if urls:
                groups.append(urls)
        result = {'uploader': clean(user.get('nickname'), 100), 'avatar': user.get('avatar') or user.get('image'),
                  'title': clean(note.get('title'), 200), 'description': clean(note.get('desc'), 1000)}
        if isinstance(note.get('imageList'), list):
            result['image_groups'] = groups
        if positive(note.get('time')):
            result['timestamp'] = note['time'] / 1000 if note['time'] > 1e11 else note['time']
        return result
    except ParseError as error:
        if error.code == 'blocked':
            raise
        return None
    except (OSError, ValueError, AttributeError, TypeError):
        return None


def xiaohongshu_author(url):
    note = xiaohongshu_note(url)
    return (note or {}).get('avatar')


def circle_avatar(path, size):
    from PIL import Image, ImageDraw, ImageOps
    try:
        image = ImageOps.exif_transpose(Image.open(path)).convert('RGB')
    except (OSError, ValueError):
        return None
    image = ImageOps.fit(image, (size, size), Image.LANCZOS, centering=(0.5, 0.4))
    mask = Image.new('L', (size * 4, size * 4), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size * 4 - 1, size * 4 - 1), fill=255)
    return image, mask.resize((size, size), Image.LANCZOS)


def compose_card(directory, platform, kind, title, description, author, published, images, avatar=None, allow_empty=False, caption_lines=3, single_cover=False):
    """方案 A：封面在前，标题/摘要分层，作者与时间置底。原图与视频发送不受影响。"""
    try:
        from PIL import Image, ImageDraw, ImageOps, ImageFilter
    except ImportError:
        return None
    files = [name for name in (images or []) if isinstance(name, str)][:MAX_LINK_IMAGES]
    if single_cover:
        files = files[:1]
    if not files and not allow_empty:
        return None
    label, brand = platform_labels.get(platform, ({'github': 'GitHub', 'game': '游戏资讯', 'rss': 'RSS'}.get(platform, platform or '链接'), '#256852'))
    width, media_pad, pad = 1080, 26, 46
    cover_width, text_max_width = width - media_pad * 2, width - pad * 2
    ink, subtle = '#202632', '#707C8C'
    fonts = {'nick': card_font(30, True), 'time': card_font(24), 'title': card_font(42, True),
             'body': card_font(30), 'badge': card_font(24, True)}
    display_author = (author or '分享内容').strip() or '分享内容'
    # 订阅正文可能已包含标题；动态标题也可能只是正文的截断前缀。
    headline, body = (title or '').strip(), (description or '').strip()
    short_title = re.sub(r'(?:\.{3}|…)+$', '', headline).strip()
    if headline and body:
        if body == headline or headline.startswith(body):
            body = ''
        elif short_title and body.startswith(short_title):
            if short_title != headline:
                headline = ''
            else:
                body = body[len(headline):].lstrip()
    title_lines = wrap_lines(headline, fonts['title'], text_max_width, 2)
    body_lines = wrap_lines(body, fonts['body'], text_max_width, caption_lines)

    def load(name):
        try:
            image = ImageOps.exif_transpose(Image.open(directory / name)).convert('RGB')
            image.thumbnail((1600, 1600))
            return image
        except (OSError, ValueError):
            return None

    grid = kind != 'video' and len(files) in (4, 6, 9)
    columns = (2 if len(files) == 4 else 3) if grid else 1
    gap = 16
    cell = (cover_width - gap * (columns - 1)) // columns
    first = load(files[0]) if files else None
    if files and first is None:
        return None
    if grid:
        frame_height = ((len(files) + columns - 1) // columns) * (cell + gap) - gap
    elif first is not None:
        # 保留竖屏和长图边缘，过长图片缩入有柔化背景的区域，避免横向白框。
        frame_height = min(1400, max(160, round(cover_width * first.height / first.width)))
    else:
        frame_height = 0
    cursor = media_pad + frame_height + 32 if files else 110
    title_top = cursor
    cursor += len(title_lines) * 58
    if title_lines and body_lines:
        cursor += 12
    body_top = cursor
    cursor += len(body_lines) * 44
    footer_top = cursor + 30
    size = 58
    # 原始日期（包含年份）保留；附带订阅类型过长时移到第二行。
    time_lines = wrap_lines(published or '', fonts['time'], text_max_width, 2)
    inline_time = len(time_lines) <= 1 and text_width(published or '', fonts['time']) <= text_max_width * 0.52
    footer_height = size if inline_time else size + 14 + 34 * len(time_lines)
    canvas = Image.new('RGB', (width, footer_top + footer_height + 38), 'white')
    if single_cover and first is not None:
        backdrop = ImageOps.fit(first, canvas.size, Image.LANCZOS).filter(ImageFilter.GaussianBlur(32))
        canvas = Image.blend(backdrop, canvas, 0.86)
    draw = ImageDraw.Draw(canvas)
    if single_cover:
        draw.rectangle((0, title_top - 18, width, canvas.height), fill='white')

    def paste_rounded(image, position, radius=28):
        mask = Image.new('L', image.size, 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, image.width - 1, image.height - 1), radius=radius, fill=255)
        canvas.paste(image, position, mask)

    if grid:
        for index, name in enumerate(files):
            image = first if index == 0 else load(name)
            if image is None:
                return None
            tile = ImageOps.fit(image, (cell, cell), Image.LANCZOS, centering=(0.5, 0.4))
            paste_rounded(tile, (media_pad + (index % columns) * (cell + gap),
                                 media_pad + (index // columns) * (cell + gap)), 20)
    elif first is not None:
        fitted = ImageOps.contain(first, (cover_width, frame_height), Image.LANCZOS)
        if fitted.size != (cover_width, frame_height):
            cover = ImageOps.fit(first, (cover_width, frame_height), Image.LANCZOS).filter(ImageFilter.GaussianBlur(32))
            cover = Image.blend(cover, Image.new('RGB', cover.size, 'white'), 0.35)
            cover.paste(fitted, ((cover_width - fitted.width) // 2, (frame_height - fitted.height) // 2))
        else:
            cover = fitted
        paste_rounded(cover, (media_pad, media_pad))

    # 小标签说明来源与类型；视频不再用遮挡画面的居中播放按钮。
    content_label = '视频' if kind == 'video' else ('%d 张图片' % len(files) if len(files) > 1 else '图文' if files else '动态')
    badge = label + ' · ' + content_label
    badge_width = round(text_width(badge, fonts['badge'])) + 32
    badge_top = media_pad + 18 if files else 38
    draw.rounded_rectangle((pad, badge_top, pad + badge_width, badge_top + 48), radius=14, fill='white', outline='#EDF0F4', width=1)
    draw_text(draw, (pad + 16, badge_top + 12), badge, fonts['badge'], brand, anchor='lt')
    for index, line in enumerate(title_lines):
        draw_text(draw, (pad, title_top + index * 58), line, fonts['title'], ink, anchor='lt')
    for index, line in enumerate(body_lines):
        draw_text(draw, (pad, body_top + index * 44), line, fonts['body'], subtle if title_lines else ink, anchor='lt')

    round_avatar = circle_avatar(directory / avatar, size) if avatar else None
    if round_avatar:
        canvas.paste(round_avatar[0], (pad, footer_top), round_avatar[1])
    else:
        draw.ellipse((pad, footer_top, pad + size, footer_top + size), fill='#EBF2F8')
        initial = text_clusters(display_author)[0]
        initial_glyph, initial_font = card_glyph(initial, fonts['nick'])
        box = draw.textbbox((0, 0), initial_glyph, font=initial_font)
        draw_text(draw, (pad + (size - box[2] + box[0]) / 2 - box[0], footer_top + (size - box[3] + box[1]) / 2 - box[1]),
                  initial, fonts['nick'], '#365B80', anchor='la')
    text_left = pad + size + 18
    time_width = text_width(published or '', fonts['time']) if inline_time else 0
    author_width = width - pad - text_left - (time_width + 28 if time_width else 0)
    author_lines = wrap_lines(display_author, fonts['nick'], author_width, 1)
    draw_text(draw, (text_left, footer_top + 15), author_lines[0], fonts['nick'], ink, anchor='lt')
    if inline_time:
        draw_text(draw, (width - pad, footer_top + 18), published or '', fonts['time'], subtle, anchor='rt')
    else:
        for index, line in enumerate(time_lines):
            draw_text(draw, (pad, footer_top + size + 14 + index * 34), line, fonts['time'], subtle, anchor='lt')
    # 带封面的卡片用高质量渐进式 JPEG（比无损 PNG 小 ~85%、编码快 ~10 倍，减少 QQ 上传触发 NapCat 10s 超时）；
    # 无封面纯文字卡片保留 PNG，体积小且文字边缘锐利。
    if files:
        name = 'card.jpg'
        try:
            canvas.convert('RGB').save(directory / name, 'JPEG', quality=86, optimize=True, progressive=True)
        except OSError:
            return None
        return name
    name = 'card.png'
    try:
        canvas.save(directory / name, 'PNG', optimize=True)
    except OSError:
        return None
    return name


def compose_game_calendar_card(directory, input_data):
    """Render game redeem codes or activity calendar into a clean HD card."""
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        return None
    width, pad = 1080, 44
    inner_width = width - pad * 2
    fonts = {
        'eyebrow': card_font(22, True),
        'title': card_font(42, True),
        'sub': card_font(24),
        'game': card_font(30, True),
        'primary': card_font(28, True),
        'secondary': card_font(23),
        'badge': card_font(21, True),
        'footer': card_font(22)
    }
    title = clean(input_data.get('title') or '游戏兑换码与活动日历', 80)
    subtitle = clean(input_data.get('subtitle') or '群屿 · 游戏日历速查', 120)
    generated = clean(input_data.get('generatedAt') or published_text(None), 60)
    footer_note = clean(input_data.get('footer') or '发送「/兑换码 游戏名」或「/日历 游戏名」按游戏查看', 120)
    raw_sections = input_data.get('sections')
    if not isinstance(raw_sections, list):
        raw_sections = []

    prepared_sections = []
    for section in raw_sections[:6]:
        if not isinstance(section, dict):
            continue
        game_name = clean(section.get('game') or '游戏', 40)
        color = str(section.get('color') or '#4B6B94').strip()
        if not re.fullmatch(r'#[0-9a-fA-F]{6}', color):
            color = '#4B6B94'
        raw_items = section.get('items')
        if not isinstance(raw_items, list):
            raw_items = []
        items = []
        for item in raw_items[:10]:
            if not isinstance(item, dict):
                continue
            badge = clean(item.get('badge') or '资讯', 24)
            tone = str(item.get('tone') or 'active')
            primary_lines = wrap_lines(clean(item.get('primary') or '', 160), fonts['primary'], inner_width - 210, 2)
            secondary_lines = wrap_lines(clean(item.get('secondary') or '', 220), fonts['secondary'], inner_width - 56, 2)
            if not primary_lines:
                continue
            row_h = 26 + len(primary_lines) * 38 + (8 + len(secondary_lines) * 32 if secondary_lines else 0) + 18
            items.append({
                'badge': badge,
                'tone': tone,
                'primary': primary_lines,
                'secondary': secondary_lines,
                'height': row_h
            })
        if not items:
            empty_text = clean(section.get('emptyText') or '当前暂无有效记录', 80)
            items.append({
                'badge': '暂无',
                'tone': 'muted',
                'primary': [empty_text],
                'secondary': [],
                'height': 78
            })
        sec_h = 68 + sum(row['height'] + 14 for row in items) + 10
        prepared_sections.append({'game': game_name, 'color': color, 'items': items, 'height': sec_h})

    if not prepared_sections:
        prepared_sections.append({
            'game': '提示',
            'color': '#4B6B94',
            'items': [{'badge': '提示', 'tone': 'muted', 'primary': ['当前没有可展示的兑换码或活动日程'], 'secondary': [], 'height': 78}],
            'height': 166
        })

    header_h = 186
    footer_h = 84
    total_h = header_h + sum(sec['height'] + 24 for sec in prepared_sections) + footer_h
    canvas = Image.new('RGB', (width, total_h), '#F6F8FC')
    draw = ImageDraw.Draw(canvas)

    # Top header banner
    draw.rounded_rectangle((pad, 32, width - pad, header_h - 14), radius=24, fill='#FFFFFF', outline='#E3EAF4', width=2)
    draw_text(draw, (pad + 32, 54), 'QUNYU GAME ASSISTANT', fonts['eyebrow'], '#4F6F9F', anchor='lt')
    draw_text(draw, (width - pad - 32, 54), generated, fonts['sub'], '#7B8798', anchor='rt')
    draw_text(draw, (pad + 32, 90), title, fonts['title'], '#1E2532', anchor='lt')
    draw_text(draw, (pad + 32, 140), subtitle, fonts['sub'], '#697586', anchor='lt')

    tone_styles = {
        'active': ('#EAF5EE', '#266847'),
        'urgent': ('#FDF1EC', '#B84A27'),
        'info': ('#EDF2FB', '#3B5E9C'),
        'muted': ('#F0F2F6', '#6E7887')
    }

    cursor = header_h + 10
    for sec in prepared_sections:
        sec_top = cursor
        sec_bottom = sec_top + sec['height']
        draw.rounded_rectangle((pad, sec_top, width - pad, sec_bottom), radius=22, fill='#FFFFFF', outline='#E5ECF5', width=2)
        draw.rounded_rectangle((pad + 24, sec_top + 22, pad + 34, sec_top + 54), radius=5, fill=sec['color'])
        draw_text(draw, (pad + 48, sec_top + 22), sec['game'], fonts['game'], '#1E2532', anchor='lt')
        row_y = sec_top + 68
        for row in sec['items']:
            row_bottom = row_y + row['height']
            draw.rounded_rectangle((pad + 22, row_y, width - pad - 22, row_bottom), radius=16, fill='#F9FBFE', outline='#EDF2F8', width=1)
            badge_bg, badge_fg = tone_styles.get(row['tone'], tone_styles['info'])
            bw = round(text_width(row['badge'], fonts['badge'])) + 28
            bx = width - pad - 42 - bw
            by = row_y + 18
            draw.rounded_rectangle((bx, by, bx + bw, by + 38), radius=11, fill=badge_bg)
            draw_text(draw, (bx + 14, by + 8), row['badge'], fonts['badge'], badge_fg, anchor='lt')
            ty = row_y + 20
            for line in row['primary']:
                draw_text(draw, (pad + 42, ty), line, fonts['primary'], '#1F2735', anchor='lt')
                ty += 38
            if row['secondary']:
                ty += 6
                for line in row['secondary']:
                    draw_text(draw, (pad + 42, ty), line, fonts['secondary'], '#667284', anchor='lt')
                    ty += 32
            row_y = row_bottom + 14
        cursor = sec_bottom + 24

    draw_text(draw, (pad + 8, cursor + 12), footer_note, fonts['footer'], '#748094', anchor='lt')
    name = 'card.png'
    try:
        canvas.save(directory / name, 'PNG', optimize=True)
    except OSError:
        return None
    return name


def published_text(value):
    """卡片展示的发布时间；容器默认 UTC，这里统一按北京时间（UTC+8）显示。"""
    stamp = value if isinstance(value, (int, float)) and value > 0 else None
    if stamp and stamp > 1e11:  # 毫秒时间戳
        stamp /= 1000
    try:
        return time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime((stamp or time.time()) + 8 * 3600))
    except (OverflowError, ValueError, OSError):
        return ''


def error_code(error):
    if isinstance(error, ParseError):
        return error.code
    if isinstance(error, (TimeoutError, socket.timeout)) or isinstance(getattr(error, 'reason', None), (TimeoutError, socket.timeout)):
        return 'timeout'
    if isinstance(error, HTTPError):
        if error.code in (401, 403, 429):
            return 'login'
        return 'network'
    text = str(error).lower()
    if 'blocked' in text:
        return 'blocked'
    if any(word in text for word in ('file too large', 'size limit')):
        return 'size'
    if 'postprocessing' in text or isinstance(error, subprocess.SubprocessError):
        return 'processing'
    if any(word in text for word in ('cookie', 'login', 'sign in', '403', '412', '429', 'captcha')):
        return 'login'
    if isinstance(error, (URLError, OSError, http.client.HTTPException)) or any(word in text for word in ('timed out', 'connection', 'resolve', '404', 'ssl', 'urlopen', 'socks', 'proxy')):
        return 'network'
    if 'requested format' in text or 'no video formats' in text:
        return 'format'
    return 'unsupported'


def bilibili_api(endpoint, params, allow_guest=False):
    payload, _, _ = read_public('https://api.bilibili.com/x/' + endpoint + '?' + urlencode(params),
                                2 * 1024 * 1024, 'application/json', {'Referer': 'https://www.bilibili.com/'})
    data = json.loads(payload)
    if data.get('code') != 0 and not (allow_guest and endpoint == 'web-interface/nav' and data.get('code') == -101 and isinstance(data.get('data'), dict)):
        raise ParseError('login' if data.get('code') in (-101, -352, -403, -412, -799) else 'unsupported')
    return data.get('data')


def analysis_download(url, target, max_bytes, referer='https://www.bilibili.com/'):
    """Stream through the guarded Python opener; ffmpeg only ever sees local files."""
    request = Request(safe_url(url), headers={'User-Agent': agent, 'Referer': referer})
    with opener.open(request, timeout=15) as response, target.open('wb') as output:
        safe_url(response.url)
        if int(response.headers.get('Content-Length') or 0) > max_bytes:
            raise ParseError('size')
        total = 0
        while True:
            chunk = response.read(128 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ParseError('size')
            output.write(chunk)
        if not total:
            raise ParseError('output')


def bilibili_wbi_sign(params):
    nav = bilibili_api('web-interface/nav', {}, allow_guest=True)
    images = nav.get('wbi_img') or {}
    key = ''.join(Path(urlparse(images.get(name, '')).path).stem for name in ('img_url', 'sub_url'))
    order = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
             33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
             61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]
    if len(key) != 64:
        raise ParseError('format')
    mixin = ''.join(key[index] for index in order)[:32]
    signed = dict(params)
    signed['wts'] = round(time.time())
    query = urlencode(sorted((name, re.sub(r"[!'()*]", '', str(value))) for name, value in signed.items()))
    signed['w_rid'] = hashlib.md5((query + mixin).encode()).hexdigest()
    return signed


def bilibili_playinfo(bvid, cid):
    params = {'bvid': bvid, 'cid': cid, 'qn': 32, 'fnval': 16, 'fourk': 0}
    try:
        return bilibili_api('player/playurl', params)
    except Exception:
        # Some videos require the current WBI endpoint; sign exactly the requested video and part.
        return bilibili_api('player/wbi/playurl', bilibili_wbi_sign(params))


def extract_bilibili_uid(raw_query):
    text = clean(raw_query, 300)
    if not text:
        return ''
    match = re.fullmatch(r'(?:uid[:：\s]*)?([1-9]\d{0,19})', text, re.I)
    if match:
        return match.group(1)
    match = re.search(r'(?:space\.bilibili\.com/|m\.bilibili\.com/space/)([1-9]\d{0,19})', text, re.I)
    return match.group(1) if match else ''


def clean_ip_label(value):
    text = clean(value, 60)
    if not text:
        return ''
    return re.sub(r'^IP属地[：:\s]*', '', text, flags=re.I).strip()


def bilibili_user(input_data):
    global opener
    raw_query = clean(input_data.get('query'), 200)
    if not raw_query:
        raise ParseError('unsupported')
    install_network_guard()
    cookies = Path(input_data.get('cookieFile', ''))
    cookie_used = False
    if cookies.is_file() and not cookies.is_symlink():
        opener = build_opener(ProxyHandler({}), SafeRedirect(), HTTPCookieProcessor(metadata_cookies(cookies)))
        cookie_used = True

    uid = extract_bilibili_uid(raw_query)
    candidates = []
    if not uid:
        search_params = {'search_type': 'bili_user', 'keyword': raw_query, 'page': 1}
        search_data = None
        try:
            search_data = bilibili_api('web-interface/wbi/search/type', bilibili_wbi_sign(search_params))
        except Exception:
            search_data = bilibili_api('web-interface/search/type', search_params)
        rows = (search_data.get('result') if isinstance(search_data, dict) else None) or []
        for row in rows[:5]:
            if not isinstance(row, dict) or not row.get('mid'):
                continue
            uname = re.sub(r'<[^>]+>', '', str(row.get('uname') or '')).strip()
            candidates.append({
                'uid': str(row['mid']),
                'name': clean(uname, 100),
                'fans': int(row.get('fans') or 0),
                'sign': clean(row.get('usign'), 200),
                'verify': clean((row.get('official_verify') or {}).get('desc'), 120),
            })
        if not candidates:
            return {'found': False, 'platform': 'bilibili', 'query': raw_query, 'cookieUsed': cookie_used,
                    'message': f'未在 B 站找到与「{raw_query}」匹配的 UP 主'}
        exact = next((item for item in candidates if item['name'].lower() == raw_query.lower()), None)
        uid = (exact or candidates[0])['uid']

    card_data = None
    acc_data = None
    dyn_data = None
    warnings = []
    try:
        card_data = bilibili_api('web-interface/card', {'mid': uid, 'photo': 'false'})
    except Exception as error:
        warnings.append(f'card:{error_code(error)}')
    try:
        acc_data = bilibili_api('space/wbi/acc/info', bilibili_wbi_sign({'mid': uid}))
    except Exception as error:
        warnings.append(f'acc:{error_code(error)}')
    try:
        dyn_data = bilibili_api('polymer/web-dynamic/v1/feed/space', {
            'host_mid': uid, 'timezone_offset': -480, 'features': 'itemOpusStyle'})
    except Exception as error:
        warnings.append(f'dynamic:{error_code(error)}')

    card = (card_data.get('card') if isinstance(card_data, dict) else None) or {}
    acc = acc_data if isinstance(acc_data, dict) else {}
    if not card and not acc:
        if any('login' in w for w in warnings):
            raise ParseError('login')
        return {'found': False, 'platform': 'bilibili', 'uid': uid, 'query': raw_query, 'cookieUsed': cookie_used,
                'message': '未能读取该 B 站用户主页信息（可能账号不存在或触发平台风控）'}

    ip_location = ''
    for candidate_ip in (
        acc.get('ip_location'),
        (acc.get('live_room') or {}).get('ip_location') if isinstance(acc.get('live_room'), dict) else '',
        card.get('ip_location'),
    ):
        cleaned_ip = clean_ip_label(candidate_ip)
        if cleaned_ip:
            ip_location = cleaned_ip
            break

    recent_dynamics = []
    dyn_rows = (dyn_data.get('items') if isinstance(dyn_data, dict) else None) or []
    for item in dyn_rows[:8]:
        if not isinstance(item, dict):
            continue
        modules = item.get('modules') or {}
        author = modules.get('module_author') or {}
        if not ip_location:
            for field in ('pub_location_text', 'ip_location', 'location'):
                cleaned_ip = clean_ip_label(author.get(field))
                if cleaned_ip:
                    ip_location = cleaned_ip
                    break
        if len(recent_dynamics) < 3:
            dyn = modules.get('module_dynamic') or {}
            major = dyn.get('major') or {}
            archive = major.get('archive') or {}
            desc_text = clean((dyn.get('desc') or {}).get('text') or archive.get('title') or (major.get('opus') or {}).get('title'), 180)
            if desc_text:
                recent_dynamics.append({
                    'time': clean(author.get('pub_time'), 40),
                    'text': desc_text,
                    'location': clean_ip_label(author.get('pub_location_text')),
                })

    official_verify = clean(
        (acc.get('official') or {}).get('title') or (card.get('Official') or {}).get('title') or (card.get('official_verify') or {}).get('desc'),
        160
    )
    return {
        'found': True,
        'platform': 'bilibili',
        'uid': uid,
        'name': clean(acc.get('name') or card.get('name'), 100),
        'sign': clean(acc.get('sign') or card.get('sign'), 300),
        'level': acc.get('level') or (card.get('level_info') or {}).get('current_level'),
        'fans': card_data.get('follower') if isinstance(card_data, dict) and card_data.get('follower') is not None else card.get('fans'),
        'following': card.get('attention'),
        'archiveCount': card_data.get('archive_count') if isinstance(card_data, dict) else None,
        'likeNum': card_data.get('like_num') if isinstance(card_data, dict) else None,
        'officialVerify': official_verify,
        'ipLocation': ip_location,
        'ipLocationNote': '' if ip_location else 'B 站网页端公开接口未返回该账号的 IP 属地（部分账号仅在手机客户端或近期带属地动态/评论中展示）',
        'profileUrl': f'https://space.bilibili.com/{uid}',
        'recentDynamics': recent_dynamics,
        'candidates': candidates[:5] if len(candidates) > 1 else [],
        'cookieUsed': cookie_used,
    }


def download_from_candidates(urls, target, max_bytes, referer='https://www.bilibili.com/'):
    """按候选顺序下载媒体，单节点超时或失败时自动切换下一镜像，仅大小超限或 SSRF 拦截立即终止。"""
    failure = 'format'
    for url in dict.fromkeys(value for value in urls if isinstance(value, str) and value):
        resolved = 'https:' + url if url.startswith('//') else url
        try:
            if referer == 'https://www.bilibili.com/':
                analysis_download(resolved, target, max_bytes)
            else:
                analysis_download(resolved, target, max_bytes, referer=referer)
            return
        except Exception as error:
            target.unlink(missing_ok=True)
            failure = error_code(error)
            if failure in ('size', 'blocked'):
                break
    raise ParseError(failure)


def bilibili_download(play, source, max_bytes, audio_only=False):
    durl = play.get('durl') or []
    tracks = (play.get('dash') or {}).get('audio' if audio_only else 'video') or []
    if len(durl) == 1:
        track = durl[0]
    elif tracks:
        select = max if audio_only else min
        track = select(tracks, key=lambda item: positive(item.get('bandwidth')) or (0 if audio_only else float('inf')))
    else:
        raise ParseError('format')
    # 优先使用官方 upos 镜像，将限速 PCDN 与非标准端口节点降级或过滤。
    raw_urls = [track.get('baseUrl') or track.get('base_url') or track.get('url')]
    raw_urls += list(track.get('backupUrl') or track.get('backup_url') or [])[:4]
    urls = rank_bilibili_cdn_urls(raw_urls) or raw_urls
    download_from_candidates(urls, source, max_bytes, referer='https://www.bilibili.com/')


def bilibili_video_info(url, max_duration):
    """直连 B 站官方 view + playurl 接口获取元数据与官方 CDN 优选播放流，跳过 yt-dlp 冷启动与慢速 PCDN。"""
    parsed = urlparse(safe_url(url))
    if (parsed.hostname or '').lower() != 'www.bilibili.com':
        return None
    match = re.fullmatch(r'/video/(BV[\da-zA-Z]{10}|av\d+)/?', parsed.path)
    if not match:
        return None
    video_id = match.group(1)
    page_str = parse_qs(parsed.query).get('p', ['1'])[0]
    page_num = int(page_str) if re.fullmatch(r'[1-9]\d{0,3}', page_str) else 1
    identity = {'bvid': video_id} if video_id.startswith('BV') else {'aid': video_id[2:]}
    view = bilibili_api('web-interface/view', identity)
    if not isinstance(view, dict) or not re.fullmatch(r'BV[\da-zA-Z]{10}', str(view.get('bvid', ''))):
        return None
    pages = view.get('pages') if isinstance(view.get('pages'), list) else []
    page_info = next((item for item in pages if isinstance(item, dict) and item.get('page') == page_num), pages[0] if pages else {})
    cid = page_info.get('cid') or view.get('cid')
    if not cid:
        return None
    duration = positive(page_info.get('duration')) or positive(view.get('duration'))
    if duration > max_duration:
        raise ParseError('duration')
    bvid = view['bvid']
    params = {'bvid': bvid, 'cid': cid, 'qn': 64, 'fnval': 16, 'fourk': 0}
    try:
        play = bilibili_api('player/wbi/playurl', bilibili_wbi_sign(params))
    except Exception:
        play = bilibili_api('player/playurl', params)
    if not isinstance(play, dict):
        return None
    dash = play.get('dash') or {}
    dash_duration = positive(dash.get('duration')) or duration
    formats = []
    for index, stream in enumerate(dash.get('video') or []):
        if not isinstance(stream, dict):
            continue
        raw_urls = [stream.get('baseUrl') or stream.get('base_url')] + list(stream.get('backupUrl') or stream.get('backup_url') or [])
        ranked = rank_bilibili_cdn_urls(raw_urls)
        if not ranked:
            continue
        bandwidth = positive(stream.get('bandwidth'))
        formats.append({
            'format_id': f'bili-v-{stream.get("id", index)}-{index}',
            'url': ranked[0], 'backup_urls': ranked[1:4], 'ext': 'mp4',
            'width': positive(stream.get('width')) or None, 'height': positive(stream.get('height')) or None,
            'vcodec': str(stream.get('codecs') or 'avc1'), 'acodec': 'none',
            'tbr': bandwidth / 1000 if bandwidth else None,
        })
    for index, stream in enumerate(dash.get('audio') or []):
        if not isinstance(stream, dict):
            continue
        raw_urls = [stream.get('baseUrl') or stream.get('base_url')] + list(stream.get('backupUrl') or stream.get('backup_url') or [])
        ranked = rank_bilibili_cdn_urls(raw_urls)
        if not ranked:
            continue
        bandwidth = positive(stream.get('bandwidth'))
        formats.append({
            'format_id': f'bili-a-{stream.get("id", index)}-{index}',
            'url': ranked[0], 'backup_urls': ranked[1:4], 'ext': 'm4a',
            'vcodec': 'none', 'acodec': str(stream.get('codecs') or 'mp4a'),
            'abr': bandwidth / 1000 if bandwidth else None,
            'tbr': bandwidth / 1000 if bandwidth else None,
        })
    if not formats:
        durl = play.get('durl') or []
        if len(durl) == 1 and isinstance(durl[0], dict):
            raw_urls = [durl[0].get('url')] + list(durl[0].get('backup_url') or [])
            ranked = rank_bilibili_cdn_urls(raw_urls)
            if ranked:
                formats.append({
                    'format_id': 'bili-durl-0', 'url': ranked[0], 'backup_urls': ranked[1:4], 'ext': 'mp4',
                    'filesize': positive(durl[0].get('size')) or None,
                    'vcodec': 'avc1', 'acodec': 'mp4a',
                })
    if not formats:
        return None
    owner = view.get('owner') or {}
    title = view.get('title') or ''
    if page_num > 1 and page_info.get('part') and page_info.get('part') not in title:
        title = f'{title} - P{page_num} {page_info["part"]}'
    pic = view.get('pic') or ''
    if isinstance(pic, str) and pic.startswith('//'):
        pic = 'https:' + pic
    face = owner.get('face') or ''
    if isinstance(face, str) and face.startswith('//'):
        face = 'https:' + face
    return {
        'id': bvid, 'title': title, 'description': view.get('desc') or '',
        'uploader': owner.get('name') or '', 'uploader_id': str(owner.get('mid') or ''),
        'avatar': face or None, 'thumbnail': pic or None,
        'timestamp': positive(view.get('pubdate')) or None,
        'duration': dash_duration, 'formats': formats,
        'webpage_url': url, 'direct_bilibili': True,
    }


def bilibili_direct_download(info, format_spec, directory, max_bytes):
    """按选定轨道并发下载 B 站 DASH 音视频流（或单文件 durl），返回 (mode, [paths])。"""
    fmt_map = {item.get('format_id'): item for item in (info.get('formats') or []) if item.get('format_id')}
    ids = format_spec.split('+')
    selected = [fmt_map.get(fid) for fid in ids]
    if not selected or any(item is None for item in selected):
        raise ParseError('format')
    if len(selected) == 1:
        target = directory / 'source.mp4'
        urls = [selected[0]['url'], *(selected[0].get('backup_urls') or [])]
        download_from_candidates(urls, target, max_bytes, referer='https://www.bilibili.com/')
        return 'single', [target]
    v_fmt, a_fmt = selected[0], selected[1]
    v_path, a_path = directory / 'direct-video.m4s', directory / 'direct-audio.m4s'
    v_urls = [v_fmt['url'], *(v_fmt.get('backup_urls') or [])]
    a_urls = [a_fmt['url'], *(a_fmt.get('backup_urls') or [])]
    with ThreadPoolExecutor(max_workers=2) as pool:
        fv = pool.submit(download_from_candidates, v_urls, v_path, max_bytes, 'https://www.bilibili.com/')
        fa = pool.submit(download_from_candidates, a_urls, a_path, max_bytes, 'https://www.bilibili.com/')
        fv.result()
        fa.result()
    if v_path.stat().st_size + a_path.stat().st_size > max_bytes * 1.05:
        raise ParseError('size')
    return 'dash', [v_path, a_path]


def bilibili_audio(input_data):
    global opener
    max_bytes, max_duration = int(input_data['maxBytes']), int(input_data['maxDuration'])
    if not (1024 * 1024 <= max_bytes <= MAX_LINK_MEDIA_BYTES and 10 <= max_duration <= 1800):
        raise ParseError('size')
    directory = Path(input_data['directory']).resolve()
    install_network_guard()
    cookies = Path(input_data.get('cookieFile', ''))
    if cookies.is_file() and not cookies.is_symlink():
        opener = build_opener(ProxyHandler({}), SafeRedirect(), HTTPCookieProcessor(metadata_cookies(cookies)))
    url = bilibili_url(safe_url(input_data['url']))
    match = re.fullmatch(r'/video/(BV[\da-zA-Z]{10}|av\d+)/?', urlparse(url).path)
    if not match or urlparse(url).hostname != 'www.bilibili.com':
        raise ParseError('unsupported')
    video_id = match[1]
    identity = {'bvid': video_id} if video_id.startswith('BV') else {'aid': video_id[2:]}
    view = bilibili_api('web-interface/view', identity)
    if not isinstance(view, dict) or not re.fullmatch(r'BV[\da-zA-Z]{10}', str(view.get('bvid', ''))) \
            or str(view.get('aid', '')) == '' or any(str(view.get(key)) != value for key, value in identity.items()):
        raise ParseError('output')
    page = int(parse_qs(urlparse(url).query).get('p', ['1'])[0])
    pages = view.get('pages') or [{'page': 1, 'cid': view.get('cid'), 'duration': view.get('duration')}]
    selected = next((item for item in pages if item.get('page') == page), None)
    if not selected or not isinstance(selected.get('cid'), int) or selected['cid'] <= 0:
        raise ParseError('unsupported')
    duration = positive(selected.get('duration'))
    if not math.isfinite(duration) or not 0 < duration <= max_duration:
        raise ParseError('duration')
    play = bilibili_playinfo(view['bvid'], selected['cid'])
    source = directory / 'source.mp4'
    bilibili_download(play, source, max_bytes, audio_only=True)
    probe = subprocess.run(['ffprobe', '-v', 'error', '-protocol_whitelist', 'file,pipe',
                            '-show_format', '-show_streams', '-of', 'json', str(source)],
                           capture_output=True, timeout=15, check=True)
    info = json.loads(probe.stdout)
    actual_duration = float(info.get('format', {}).get('duration') or 0)
    if not math.isfinite(actual_duration) or not 0 < actual_duration <= max_duration \
            or not any(stream.get('codec_type') == 'audio' for stream in info.get('streams', [])):
        raise ParseError('output')
    return {'file': source.name, 'title': clean(view.get('title'), 200), 'duration': actual_duration}


def bilibili_contact_sheets(source, directory, max_duration, max_sheets):
    try:
        from PIL import Image, ImageDraw, ImageOps
    except ImportError:
        raise ParseError('dependencies') from None
    if not shutil.which('ffmpeg') or not shutil.which('ffprobe'):
        raise ParseError('dependencies')
    probe = subprocess.run(['ffprobe', '-v', 'error', '-protocol_whitelist', 'file,pipe',
                            '-show_format', '-show_streams', '-of', 'json', str(source)],
                           capture_output=True, timeout=15, check=True)
    info = json.loads(probe.stdout)
    duration = float(info.get('format', {}).get('duration') or 0)
    if not math.isfinite(duration) or not 0 < duration <= max_duration:
        raise ParseError('duration')
    if not any(stream.get('codec_type') == 'video' for stream in info.get('streams', [])):
        raise ParseError('output')
    count = min(max_sheets * 4, max(1, math.ceil(duration)))
    stamps = [round((max(0, duration - 0.2)) * i / max(1, count - 1), 2) for i in range(count)]
    frames = []
    for index, stamp in enumerate(stamps):
        name = directory / ('frame-%02d.jpg' % index)
        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-threads', '2',
                        '-protocol_whitelist', 'file,pipe', '-ss', str(stamp), '-i', str(source),
                        '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=640:360:force_original_aspect_ratio=decrease',
                        '-threads', '2', str(name)], capture_output=True, timeout=15, check=True)
        if not name.is_file():
            raise ParseError('output')
        frames.append(name)
    sheets = []
    for offset in range(0, len(frames), 4):
        sheet = Image.new('RGB', (1280, 784), '#161b22')
        draw = ImageDraw.Draw(sheet)
        for cell, name in enumerate(frames[offset:offset + 4]):
            x, y = (cell % 2) * 640, (cell // 2) * 392
            with Image.open(name) as frame:
                frame = ImageOps.contain(frame.convert('RGB'), (640, 360))
                sheet.paste(frame, (x + (640 - frame.width) // 2, y + (360 - frame.height) // 2))
            draw.text((x + 12, y + 366), '#%02d  %.2fs' % (offset + cell + 1, stamps[offset + cell]), fill='white')
        name = 'analysis-%d.jpg' % len(sheets)
        sheet.save(directory / name, 'JPEG', quality=88)
        sheets.append(name)
    return sheets, stamps, any(stream.get('codec_type') == 'audio' for stream in info.get('streams', []))


def analyze_bilibili(input_data):
    """Collect evidence for DS without posting videos or executing model-provided commands."""
    global opener
    max_bytes, max_duration = int(input_data['maxBytes']), int(input_data['maxDuration'])
    if not (1024 * 1024 <= max_bytes <= MAX_LINK_MEDIA_BYTES and 10 <= max_duration <= 1800):
        raise ParseError('size')
    directory = Path(input_data['directory']).resolve()
    install_network_guard()
    cookies = Path(input_data.get('cookieFile', ''))
    if cookies.is_file() and not cookies.is_symlink():
        opener = build_opener(ProxyHandler({}), SafeRedirect(), HTTPCookieProcessor(metadata_cookies(cookies)))
    url = bilibili_url(safe_url(input_data['url']))
    match = re.fullmatch(r'/video/(BV[\da-zA-Z]{10}|av\d+)/?', urlparse(url).path)
    if not match or urlparse(url).hostname != 'www.bilibili.com':
        raise ParseError('unsupported')
    video_id = match[1]
    identity = {'bvid': video_id} if video_id.startswith('BV') else {'aid': video_id[2:]}
    view = bilibili_api('web-interface/view', identity)
    if not isinstance(view, dict) or not re.fullmatch(r'BV[\da-zA-Z]{10}', str(view.get('bvid', ''))) \
            or str(view.get('aid', '')) == '' or any(str(view.get(key)) != value for key, value in identity.items()):
        raise ParseError('output')
    page = int(parse_qs(urlparse(url).query).get('p', ['1'])[0])
    pages = view.get('pages') or [{'page': 1, 'cid': view.get('cid'), 'duration': view.get('duration')}]
    selected = next((item for item in pages if item.get('page') == page), None)
    if not selected or not isinstance(selected.get('cid'), int) or selected['cid'] <= 0:
        raise ParseError('unsupported')
    bvid, aid, cid = view['bvid'], view['aid'], selected['cid']
    canonical = 'https://www.bilibili.com/video/' + bvid + ('?p=%d' % page if page != 1 else '')
    result = {'url': canonical, 'bvid': bvid, 'page': page, 'part': clean(selected.get('part'), 200),
              'title': clean(view.get('title'), 200), 'author': clean((view.get('owner') or {}).get('name'), 100),
              'description': clean(view.get('desc'), 6000), 'duration': positive(selected.get('duration')),
              'published': published_text(view['pubdate']) if positive(view.get('pubdate')) else '',
              'dimensions': selected.get('dimension') or view.get('dimension'),
              'tags': [], 'comments': [], 'related': [], 'subtitles': [], 'sheets': [], 'frameTimes': [],
              'visualStatus': 'disabled', 'audioAnalyzed': False, 'warnings': {}}

    def optional(callback):
        try:
            return callback()
        except Exception as error:
            return {'_error': error_code(error)}

    tasks = {
        'page': lambda: page_metadata(canonical),
        'tags': lambda: bilibili_api('tag/archive/tags', {'bvid': bvid}),
        'comments': lambda: bilibili_api('v2/reply', {'type': 1, 'oid': aid, 'pn': 1, 'ps': 10, 'sort': 2}),
        'related': lambda: bilibili_api('web-interface/archive/related', {'bvid': bvid}),
        'player': lambda: bilibili_api('player/wbi/v2', {'bvid': bvid, 'cid': cid})
    }
    with ThreadPoolExecutor(max_workers=5) as pool:
        pending = {key: pool.submit(optional, callback) for key, callback in tasks.items()}
        extra = {key: future.result() for key, future in pending.items()}
    for key, value in extra.items():
        if isinstance(value, dict) and '_error' in value:
            result['warnings'][key] = value['_error']
    result['pageDescription'] = clean((extra.get('page') or {}).get('description'), 2000)
    tags = extra['tags'] if isinstance(extra['tags'], list) else []
    result['tags'] = [clean(tag.get('tag_name'), 80) for tag in tags[:20] if isinstance(tag, dict)]
    comments = extra['comments'] if isinstance(extra['comments'], dict) else {}
    seen = set()
    for item in (comments.get('hots') or []) + (comments.get('replies') or []):
        if not isinstance(item, dict) or item.get('rpid') in seen:
            continue
        seen.add(item.get('rpid'))
        result['comments'].append({'text': clean((item.get('content') or {}).get('message'), 700)})
        if len(result['comments']) >= 10:
            break
    related = extra['related'] if isinstance(extra['related'], list) else []
    result['related'] = [{'title': clean(item.get('title'), 200), 'bvid': clean(item.get('bvid'), 30)}
                         for item in related[:5] if isinstance(item, dict)]
    player = extra['player'] if isinstance(extra['player'], dict) else {}
    subtitles = (player.get('subtitle') or {}).get('subtitles') or []
    subtitles = sorted((item for item in subtitles if isinstance(item, dict)), key=lambda item: not str(item.get('lan', '')).startswith('zh'))
    if subtitles:
        try:
            subtitle_url = str(subtitles[0].get('subtitle_url') or '')
            if subtitle_url.startswith('//'):
                subtitle_url = 'https:' + subtitle_url
            payload, _, _ = read_public(subtitle_url, 2 * 1024 * 1024, 'application/json')
            size = 0
            for line in (json.loads(payload).get('body') or [])[:2000]:
                text = clean(line.get('content'), 500)
                size += len(text)
                if size > 16000:
                    result['warnings']['subtitles'] = 'truncated'
                    break
                result['subtitles'].append({'from': positive(line.get('from')), 'to': positive(line.get('to')), 'text': text})
        except Exception as error:
            result['warnings']['subtitles'] = error_code(error)
    max_sheets = max(0, min(3, int(input_data.get('maxSheets', 3))))
    if input_data.get('allowVideo') is False or not max_sheets:
        result['warnings']['visual'] = 'disabled_by_settings' if input_data.get('allowVideo') is False else 'image_limit'
        return result
    result['visualStatus'] = 'failed'
    try:
        if result['duration'] > max_duration:
            raise ParseError('duration')
        if not shutil.which('ffmpeg') or not shutil.which('ffprobe'):
            raise ParseError('dependencies')
        play = bilibili_playinfo(bvid, cid)
        # A DASH video track is sufficient for visual analysis; do not claim to have listened to it.
        source = directory / 'analysis-source.mp4'
        bilibili_download(play, source, max_bytes)
        sheets, times, has_audio = bilibili_contact_sheets(source, directory, max_duration, max_sheets)
        result.update({'sheets': sheets, 'frameTimes': times, 'downloadedTrackHasAudio': has_audio, 'visualStatus': 'completed'})
    except Exception as error:
        result['warnings']['visual'] = error_code(error)
    return result


def _load_ytdlp():
    try:
        from yt_dlp import YoutubeDL
        return YoutubeDL
    except ImportError:
        raise ParseError('dependencies')


def _probe_media(path):
    probe = subprocess.run(['ffprobe', '-v', 'error', '-show_format', '-show_streams', '-of', 'json', str(path)],
                           capture_output=True, timeout=20, check=True)
    return json.loads(probe.stdout)


def _codec_args(streams):
    """按音视频轨分别决定 copy 或转码，避免非 AAC 音频连累 H.264 视频轨被迫软重编码。"""
    video_copy = all(stream.get('codec_name') == 'h264' for stream in streams if stream.get('codec_type') == 'video')
    audio_copy = all(stream.get('codec_name') == 'aac' for stream in streams if stream.get('codec_type') == 'audio')
    if video_copy and audio_copy:
        return ['-c', 'copy']
    v_args = ['-c:v', 'copy'] if video_copy else ['-c:v', 'libx264', '-threads', '2', '-preset', 'superfast', '-crf', '28', '-vf', "scale='min(1280,iw)':-2"]
    a_args = ['-c:a', 'copy'] if audio_copy else ['-c:a', 'aac', '-b:a', '96k']
    return v_args + a_args


@contextlib.contextmanager
def video_slot(directory, enabled):
    """Only lock once metadata proves this is video. The OS releases the lock on worker exit."""
    if not enabled or os.name != 'posix':
        yield
        return
    import fcntl
    # Jobs have private output directories under the same media root.
    fd = os.open(directory.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


NETEASE_ALLOWED_HOSTS = ('music.163.com', 'y.music.163.com')
NETEASE_HEADERS = {'Referer': 'https://music.163.com/', 'Origin': 'https://music.163.com'}


def netease_url(url):
    """展开 163cn.tv 短链并提取网易云 (kind, item_id)。"""
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if host == '163cn.tv' or host.endswith('.163cn.tv'):
        _, _, final = read_public(url, 512 * 1024, 'text/html', {'Referer': 'https://music.163.com/'})
        parsed = urlparse(final)
        host = (parsed.hostname or '').lower()
        if not (host == 'music.163.com' or host.endswith('.music.163.com')):
            raise ParseError('unsupported')
    route = parsed.fragment if parsed.fragment.startswith('/') else f"{parsed.path}{'?' + parsed.query if parsed.query else ''}"
    match = re.search(r'^/(?:m/)?(song|playlist|album|mv|dj|program)(?:/(\d{1,20})|\?([^#]+))?', route, re.I)
    if not match:
        return None, None, url
    kind = match.group(1).lower()
    item_id = match.group(2) or (parse_qs(match.group(3) or '').get('id') or [''])[0]
    if not re.fullmatch(r'\d{1,20}', str(item_id or '')):
        return None, None, url
    canonical = f'https://music.163.com/{kind}?id={item_id}'
    return kind, item_id, canonical


def _netease_json(endpoint):
    data, _, _ = read_public(endpoint, 2 * 1024 * 1024, 'application/json,text/plain,*/*', NETEASE_HEADERS)
    return json.loads(data.decode('utf-8', 'replace'))


def _format_duration_ms(ms):
    try:
        sec = max(0, int(round(int(ms) / 1000)))
    except (TypeError, ValueError):
        return ''
    if not sec:
        return ''
    m, s = divmod(sec, 60)
    return f'{m}:{s:02d}'


def _netease_download_audio(item_id, directory, max_bytes, max_duration):
    """尝试下载网易云公开外链并转码为 192k AAC（audio.m4a）。

    返回 (audio_name, reason, download_ms, mux_ms)：
    - reason 为 '' 表示成功或未受限，'vip_limited' 表示 VIP/版权受限，'network_error' 表示网络或转码失败。
    """
    outer_url = f'https://music.163.com/song/media/outer/url?id={item_id}.mp3'
    t_dl = time.monotonic()
    try:
        audio_bytes, ctype, final_url = read_public(
            outer_url, min(max_bytes, 40 * 1024 * 1024), 'audio/*,application/octet-stream', NETEASE_HEADERS
        )
    except HTTPError as error:
        dl_ms = round((time.monotonic() - t_dl) * 1000)
        return None, ('vip_limited' if error.code in (403, 404) else 'network_error'), dl_ms, 0
    except Exception:
        dl_ms = round((time.monotonic() - t_dl) * 1000)
        return None, 'network_error', dl_ms, 0
    dl_ms = round((time.monotonic() - t_dl) * 1000)
    ctype_l = (ctype or '').lower()
    final_path = (urlparse(final_url or '').path or '').lower()
    if (final_path == '/404' or len(audio_bytes) < 4096 or 'text/html' in ctype_l
            or audio_bytes.lstrip()[:15].lower().startswith((b'<!doctype', b'<html', b'{'))):
        return None, 'vip_limited', dl_ms, 0
    src = directory / 'source_audio.mp3'
    out = directory / 'audio.m4a'
    src.write_bytes(audio_bytes)
    t_mux = time.monotonic()
    try:
        subprocess.run(
            ['ffmpeg', '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file,pipe',
             '-i', str(src), '-t', str(max_duration), '-vn', '-threads', '2',
             '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-movflags', '+faststart', str(out)],
            capture_output=True, timeout=120, check=True
        )
        mux_ms = round((time.monotonic() - t_mux) * 1000)
        if out.is_file() and 0 < out.stat().st_size <= max_bytes:
            return 'audio.m4a', '', dl_ms, mux_ms
    except Exception:
        out.unlink(missing_ok=True)
    finally:
        src.unlink(missing_ok=True)
    return None, 'network_error', dl_ms, round((time.monotonic() - t_mux) * 1000)


def netease_post(url, directory, *, wants_video=True, allow_audio=True, max_bytes=40 * 1024 * 1024, max_duration=480):
    """解析网易云单曲/歌单/专辑/电台/MV（单曲可选附带语音试听，MV 可选附带视频）。"""
    t_meta = time.monotonic()
    kind, item_id, canonical = netease_url(url)
    if not kind or not item_id:
        raise ParseError('unsupported')
    title, description, author, cover_url, avatar_url = '', '', '', '', ''
    video_formats = []
    audio_file = None
    audio_reason = ''
    audio_download_ms = 0
    audio_mux_ms = 0

    if kind == 'song':
        song = None
        try:
            body = _netease_json(f'https://music.163.com/api/song/detail/?id={item_id}&ids=%5B{item_id}%5D')
            songs = body.get('songs') if isinstance(body, dict) else None
            if isinstance(songs, list) and songs and isinstance(songs[0], dict):
                song = songs[0]
        except Exception:
            song = None
        parts = []
        if song:
            title = clean(song.get('name'), 200)
            artists = [clean(a.get('name'), 60) for a in (song.get('artists') or song.get('ar') or []) if isinstance(a, dict) and a.get('name')]
            author = clean(' / '.join(artists), 100)
            album = song.get('album') or song.get('al') or {}
            album_name = clean(album.get('name'), 120)
            cover_url = album.get('picUrl') or ''
            avatar_url = next((a.get('picUrl') or a.get('img1v1Url') or '' for a in (song.get('artists') or song.get('ar') or []) if isinstance(a, dict)), '')
            dur_text = _format_duration_ms(song.get('duration') or song.get('dt'))
            parts = [p for p in [f'歌手：{author}' if author else '', f'专辑：《{album_name}》' if album_name else '', f'时长：{dur_text}' if dur_text else ''] if p]
        else:
            meta = page_metadata(canonical)
            title = clean(meta.get('title'), 200)
            if meta.get('description'):
                parts = [clean(meta.get('description'), 900)]
            cover_url = meta.get('thumbnail') or ''
        meta_ms = round((time.monotonic() - t_meta) * 1000)
        if allow_audio:
            audio_file, audio_reason, audio_download_ms, audio_mux_ms = _netease_download_audio(item_id, directory, max_bytes, max_duration)
            if audio_reason == 'vip_limited':
                parts.append('（VIP 或版权受限歌曲，仅展示信息）')
        description = clean(' · '.join(parts), 1000)
    elif kind == 'playlist':
        pl = None
        try:
            body = _netease_json(f'https://music.163.com/api/v6/playlist/detail?id={item_id}&n=10')
            pl = body.get('playlist') if isinstance(body, dict) else None
        except Exception:
            pl = None
        if isinstance(pl, dict):
            title = clean(pl.get('name'), 200)
            creator = pl.get('creator') or {}
            author = clean(creator.get('nickname'), 100)
            avatar_url = creator.get('avatarUrl') or ''
            cover_url = pl.get('coverImgUrl') or ''
            tracks = [clean(t.get('name'), 60) for t in (pl.get('tracks') or [])[:6] if isinstance(t, dict) and t.get('name')]
            track_count = pl.get('trackCount') or len(pl.get('trackIds') or [])
            summary = [f'歌单共 {track_count} 首' if track_count else '网易云歌单']
            if tracks:
                summary.append('收录：' + '、'.join(tracks))
            if pl.get('description'):
                summary.append(clean(pl.get('description'), 300))
            description = clean('\n'.join(summary), 1000)
        else:
            meta = page_metadata(canonical)
            title, description, cover_url = clean(meta.get('title'), 200), clean(meta.get('description'), 1000), meta.get('thumbnail') or ''
        meta_ms = round((time.monotonic() - t_meta) * 1000)
    elif kind == 'album':
        alb = None
        top_songs = []
        try:
            body = _netease_json(f'https://music.163.com/api/v1/album/{item_id}')
            if isinstance(body, dict) and body.get('code') == 200 and isinstance(body.get('album'), dict):
                alb = body['album']
                top_songs = body.get('songs') if isinstance(body.get('songs'), list) else []
        except Exception:
            alb = None
        if isinstance(alb, dict):
            title = clean(alb.get('name'), 200)
            artists = [clean(a.get('name'), 60) for a in (alb.get('artists') or []) if isinstance(a, dict) and a.get('name')]
            author = clean(' / '.join(artists) or clean((alb.get('artist') or {}).get('name'), 100), 100)
            avatar_url = (alb.get('artist') or {}).get('picUrl') or ''
            cover_url = alb.get('picUrl') or ''
            song_list = top_songs or (alb.get('songs') or [])
            songs = [clean(s.get('name'), 60) for s in song_list[:6] if isinstance(s, dict) and s.get('name')]
            summary = [f'专辑共 {alb.get("size") or len(song_list)} 首' if (alb.get('size') or song_list) else '网易云专辑']
            if songs:
                summary.append('曲目：' + '、'.join(songs))
            description = clean('\n'.join(summary), 1000)
        else:
            meta = page_metadata(canonical)
            title, description, cover_url = clean(meta.get('title'), 200), clean(meta.get('description'), 1000), meta.get('thumbnail') or ''
        meta_ms = round((time.monotonic() - t_meta) * 1000)
    elif kind in ('dj', 'program'):
        prog = None
        try:
            body = _netease_json(f'https://music.163.com/api/dj/program/detail?id={item_id}')
            if isinstance(body, dict) and isinstance(body.get('program'), dict):
                prog = body['program']
        except Exception:
            prog = None
        if isinstance(prog, dict):
            title = clean(prog.get('name'), 200)
            dj = prog.get('dj') or {}
            author = clean(dj.get('nickname') or (prog.get('radio') or {}).get('name'), 100)
            avatar_url = dj.get('avatarUrl') or ''
            cover_url = prog.get('coverUrl') or (prog.get('radio') or {}).get('picUrl') or ''
            dur_text = _format_duration_ms(prog.get('duration'))
            radio_name = clean((prog.get('radio') or {}).get('name'), 100)
            parts = [p for p in [f'播客：{radio_name}' if radio_name else '', f'时长：{dur_text}' if dur_text else '', clean(prog.get('description'), 400)] if p]
            description = clean(' · '.join(parts), 1000)
        else:
            meta = page_metadata(canonical)
            title, description, cover_url = clean(meta.get('title'), 200), clean(meta.get('description'), 1000), meta.get('thumbnail') or ''
        meta_ms = round((time.monotonic() - t_meta) * 1000)
    elif kind == 'mv':
        mv = None
        try:
            body = _netease_json(f'https://music.163.com/api/mv/detail?id={item_id}&type=mp4')
            mv = body.get('data') if isinstance(body, dict) else None
        except Exception:
            mv = None
        if isinstance(mv, dict):
            title = clean(mv.get('name'), 200)
            author = clean(mv.get('artistName'), 100)
            cover_url = mv.get('cover') or ''
            description = clean(mv.get('briefDesc') or mv.get('desc') or (f'歌手：{author}' if author else ''), 1000)
            brs = mv.get('brs') or {}
            if isinstance(brs, dict):
                # 遵循 720p 优先策略，1080p 作为兜底候选。
                for res in ('720', '480', '240', '1080'):
                    mv_url = brs.get(res)
                    if isinstance(mv_url, str) and mv_url.startswith(('http://', 'https://')):
                        video_formats.append({'format_id': f'mv-{res}', 'url': mv_url, 'height': int(res), 'ext': 'mp4'})
        else:
            meta = page_metadata(canonical)
            title, description, cover_url = clean(meta.get('title'), 200), clean(meta.get('description'), 1000), meta.get('thumbnail') or ''
        if wants_video and not video_formats:
            raise ParseError('format')
        meta_ms = round((time.monotonic() - t_meta) * 1000)
    else:
        meta = page_metadata(canonical)
        title, description, cover_url = clean(meta.get('title'), 200), clean(meta.get('description'), 1000), meta.get('thumbnail') or ''
        meta_ms = round((time.monotonic() - t_meta) * 1000)

    if not title and not description and not audio_file and not video_formats:
        raise ParseError('unsupported')
    result = {
        'title': title or '网易云音乐分享',
        'description': description,
        'author': author,
        'images': [],
        'cover_url': cover_url,
        'avatar_url': avatar_url,
        'kind': kind,
        'audio': audio_file,
        'audio_reason': audio_reason,
        'video_formats': video_formats,
        'meta_ms': meta_ms,
        'download_ms': audio_download_ms,
        'mux_ms': audio_mux_ms,
    }
    return result


def parse(input_data):
    global opener
    t_start = time.monotonic()
    if not shutil.which('ffmpeg') or not shutil.which('ffprobe'):
        raise ParseError('dependencies')
    safe_url(input_data['url'])
    directory = Path(input_data['directory']).resolve()
    max_bytes, max_duration = int(input_data['maxBytes']), int(input_data['maxDuration'])
    if not (1024 * 1024 <= max_bytes <= MAX_LINK_MEDIA_BYTES and 10 <= max_duration <= 1800):
        raise ParseError('size')
    # Inherited by ffmpeg: even unknown-length streams cannot create an unbounded file.
    if os.name == 'posix':
        import resource
        resource.setrlimit(resource.RLIMIT_FSIZE, (max_bytes, max_bytes))
    install_network_guard()
    options = {'quiet': True, 'no_warnings': True, 'logger': QuietLogger(), 'noplaylist': True,
               'playlistend': 1, 'extract_flat': False, 'skip_download': True, 'ignore_no_formats_error': True,
               'socket_timeout': 15, 'retries': 1, 'fragment_retries': 1, 'extractor_retries': 1,
               'cachedir': False, 'proxy': '', 'enable_file_urls': False, 'usenetrc': False,
               'js_runtimes': {'node': {'path': shutil.which('node')}}, 'remote_components': [],
               'http_headers': {'User-Agent': agent}}
    cookies = Path(input_data.get('cookieFile', ''))
    opener = network_opener(cookies, input_data.get('proxyUrl', '') if input_data['platform'] == 'twitter' else '')
    if cookies.is_file() and not cookies.is_symlink():
        options['cookiefile'] = str(cookies)
    url = bilibili_url(input_data['url']) if input_data['platform'] == 'bilibili' else xiaohongshu_url(input_data['url']) if input_data['platform'] == 'xiaohongshu' else input_data['url']
    info, extraction_error, direct_douyin, douyin_direct_info, bilibili_direct_info = None, None, False, False, False
    # The group may disable video parsing: then never download a video, only read page metadata.
    wants_video = bool(input_data.get('video')) and input_data.get('allowVideo', True)
    timings = {'mode': 'meta'}
    if input_data['platform'] == 'netease':
        with contextlib.redirect_stdout(sys.stderr):
            ne = netease_post(
                input_data['url'], directory,
                wants_video=wants_video, allow_audio=bool(input_data.get('allowAudio')),
                max_bytes=max_bytes, max_duration=max_duration
            )
            timings['mode'] = 'netease_' + ne['kind']
            timings['metaMs'] = ne.get('meta_ms', round((time.monotonic() - t_start) * 1000))
            if ne.get('download_ms'):
                timings['downloadMs'] = ne['download_ms']
            if ne.get('mux_ms'):
                timings['muxMs'] = ne['mux_ms']
            out = {'title': ne['title'], 'description': ne['description'], 'author': ne['author'], 'images': []}

            def fetch_assets():
                with ThreadPoolExecutor(max_workers=2) as asset_pool:
                    av_fut = asset_pool.submit(download_avatar_cached, [ne['avatar_url']], directory, 'avatar.jpg') if ne['avatar_url'] else None
                    cv_fut = asset_pool.submit(download_asset, ne['cover_url'], directory, 'cover.jpg') if ne['cover_url'] else None
                    return (av_fut.result() if av_fut else None), (cv_fut.result() if cv_fut else None)

            if ne['kind'] == 'mv' and wants_video and ne['video_formats']:
                wait_started = time.monotonic()
                with video_slot(directory, input_data.get('serializeVideo')), ThreadPoolExecutor(max_workers=1) as card_pool:
                    timings['videoWaitMs'] = round((time.monotonic() - wait_started) * 1000)
                    def build_mv_card():
                        tc0 = time.monotonic()
                        av, cv = fetch_assets()
                        c = compose_card(directory, 'netease', 'video', out['title'], out['description'] or out['title'],
                                         out['author'], '', [cv] if cv else [], av, allow_empty=True)
                        return c, round((time.monotonic() - tc0) * 1000)
                    card_future = card_pool.submit(build_mv_card)
                    t_dl = time.monotonic()
                    try:
                        download_from_candidates([fmt['url'] for fmt in ne['video_formats']], directory / 'source.mp4', max_bytes, referer='https://music.163.com/')
                    except ParseError:
                        raise
                    except Exception as error:
                        if any(f.is_file() and f.stat().st_size >= max_bytes for f in directory.iterdir()):
                            raise ParseError('size') from None
                        raise ParseError(error_code(error)) from None
                    timings['downloadMs'] = round((time.monotonic() - t_dl) * 1000)
                    t_mux = time.monotonic()
                    try:
                        source = directory / 'source.mp4'
                        if not source.is_file() or source.stat().st_size > max_bytes:
                            raise ParseError('size' if source.is_file() else 'output')
                        details = _probe_media(source)
                        duration = float(details.get('format', {}).get('duration') or 0)
                        if duration <= 0 or duration > max_duration:
                            raise ParseError('duration')
                        streams = details.get('streams') or []
                        if not any(stream.get('codec_type') == 'video' for stream in streams):
                            raise ParseError('output')
                        codecs = _codec_args(streams)
                        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file,pipe',
                                        '-i', str(source), '-map', '0:v:0', '-map', '0:a:0?', *codecs,
                                        '-movflags', '+faststart', str(directory / 'video.mp4')], capture_output=True, timeout=120, check=True)
                        output_video = directory / 'video.mp4'
                        if not output_video.is_file() or output_video.stat().st_size > max_bytes:
                            raise ParseError('size' if output_video.is_file() else 'output')
                    except ParseError:
                        raise
                    except Exception as error:
                        raise ParseError(error_code(error)) from None
                    timings['muxMs'] = round((time.monotonic() - t_mux) * 1000)
                    out['video'] = 'video.mp4'
                    out['duration'] = duration
                    card, card_ms = card_future.result()
                    timings['cardMs'] = card_ms
                    if card:
                        out['card'] = card
            else:
                if ne.get('audio'):
                    out['audio'] = ne['audio']
                t_card = time.monotonic()
                avatar_file, cover_file = fetch_assets()
                card = compose_card(directory, 'netease', 'photo',
                                    out['title'], out['description'] or out['title'], out['author'], '',
                                    [cover_file] if cover_file else [], avatar_file, allow_empty=True)
                timings['cardMs'] = round((time.monotonic() - t_card) * 1000)
                if card:
                    out['card'] = card
            out['timings'] = timings
            return out
    with contextlib.redirect_stdout(sys.stderr):
        if input_data['platform'] == 'twitter':
            info = twitter_info(url, allow_video=wants_video)
        dynamic = bilibili_dynamic(url) if input_data['platform'] == 'bilibili' else None
        if dynamic:
            info = dynamic
        if wants_video and input_data['platform'] == 'douyin':
            direct_douyin = True
            try:
                info = douyin_info(input_data['url'])
                douyin_direct_info = True
                timings['mode'] = 'douyin_direct'
            except Exception as error:
                extraction_error = error_code(error)
                if extraction_error == 'blocked':
                    raise ParseError('blocked')
        if wants_video and input_data['platform'] == 'bilibili' and (not dynamic or dynamic.get('video_url')):
            bili_target = dynamic['video_url'] if dynamic else url
            try:
                bili_info = bilibili_video_info(bili_target, max_duration)
                if bili_info:
                    info = bili_info
                    bilibili_direct_info = True
                    timings['mode'] = 'bilibili_direct'
            except ParseError as error:
                if error.code in ('blocked', 'duration', 'size'):
                    raise
                extraction_error = error.code
            except Exception as error:
                extraction_error = error_code(error)
        weibo = None
        weibo_direct_info = False
        if input_data['platform'] == 'weibo':
            # 先读微博作品接口判断是否为纯图文；纯图文直接跳过 yt-dlp，避免无效提取耗时。
            try:
                weibo = weibo_post(input_data['url'], str(cookies) if cookies.is_file() else '')
                if weibo and not weibo.get('has_video'):
                    weibo_direct_info = True
                    timings['mode'] = 'weibo_direct'
            except ParseError:
                raise
            except Exception:
                weibo = None
        if wants_video and input_data['platform'] != 'twitter' and (not dynamic or dynamic.get('video_url')) \
                and not douyin_direct_info and not bilibili_direct_info and not weibo_direct_info:
            YoutubeDL = _load_ytdlp()
            try:
                with YoutubeDL(options) as ydl:
                    info = ydl.extract_info(dynamic['video_url'] if dynamic else url, download=False)
                extraction_error = None
                timings['mode'] = 'ytdlp'
            except Exception as error:
                extraction_error = error_code(error)
                if extraction_error == 'blocked':
                    raise ParseError('blocked')
        if dynamic:
            extracted = info if isinstance(info, dict) else {}
            info = {**extracted, **dynamic}
            if extracted.get('thumbnail'):
                info['thumbnail'] = extracted['thumbnail']
            if extracted.get('direct_bilibili'):
                info['direct_bilibili'] = True
        if not isinstance(info, dict):
            info = {'title': weibo['title'], 'description': weibo['description'], 'uploader': weibo['author'],
                    'thumbnails': [{'url': url} for url in weibo['images']],
                    'has_video': bool(weibo.get('has_video'))} if weibo else page_metadata(url)
        elif weibo:
            # 视频帖也可能带图，图文信息以访客接口为准补全。
            if not info.get('title'):
                info['title'] = weibo['title']
            if not info.get('description'):
                info['description'] = weibo['description']
            if not info.get('uploader'):
                info['uploader'] = weibo['author']
            if weibo['images']:
                info['thumbnails'] = [{'url': url} for url in weibo['images']] + (info.get('thumbnails') or [])
        if input_data['platform'] == 'xiaohongshu':
            note = xiaohongshu_note(url)
            if note:
                for key, value in note.items():
                    if value or key == 'image_groups':
                        info[key] = value
        # Process a single video/post; never crawl playlists, feeds or comment sections.
        if info.get('_type') in ('playlist', 'multi_video'):
            entries = iter(info.get('entries') or [])
            info = next((entry for entry in entries if isinstance(entry, dict)), None)
            if not info:
                raise ParseError('unsupported')
        timings['metaMs'] = round((time.monotonic() - t_start) * 1000)
        result = {'title': clean(info.get('title'), 200), 'description': clean(info.get('description'), 1000),
                  'author': clean(info.get('uploader') or info.get('channel') or info.get('uploader_id'), 100), 'images': []}
        published = (weibo or {}).get('published') or published_text(info.get('timestamp'))
        # 卡片用的作者头像：优先平台返回的字段，其次按平台单独取。
        avatar_urls = list(dict.fromkeys(value for value in [
            *((weibo or {}).get('avatar_candidates') or []), *(info.get('avatar_candidates') or []), (weibo or {}).get('avatar'), info.get('avatar')
        ] if isinstance(value, str) and value))
        formats = info.get('formats') or ([] if not info.get('url') else [info])

        def resolve_avatar():
            urls_to_try = list(avatar_urls)
            if not urls_to_try and input_data['platform'] == 'bilibili':
                avatar_url = bilibili_avatar(info.get('uploader_id') or info.get('channel_id'))
                if avatar_url:
                    urls_to_try.append(avatar_url)
            return download_avatar_cached(urls_to_try, directory, 'avatar.jpg')

        if formats and wants_video:
            if info.get('is_live') or info.get('live_status') in ('is_live', 'is_upcoming') or (info.get('duration') or 0) > max_duration:
                raise ParseError('duration')

            def build_video_card():
                tc0 = time.monotonic()
                avatar_file = resolve_avatar()
                thumb = info.get('thumbnail') or next((item.get('url') for item in (info.get('thumbnails') or [])
                                                       if isinstance(item, dict) and item.get('url')), '')
                cover = download_asset(thumb, directory, 'cover.jpg') if thumb else None
                card = compose_card(directory, input_data['platform'], 'video', result['title'],
                                    result['description'] or result['title'], result['author'], published, [cover], avatar_file) if cover else None
                return card, round((time.monotonic() - tc0) * 1000)

            def progress(_):
                size = sum(file.stat().st_size for file in directory.iterdir() if file.is_file())
                if size > max_bytes * 2:
                    raise ParseError('size')

            def filter_video(value, *, incomplete=False):
                if value.get('is_live') or (value.get('duration') or 0) > max_duration:
                    return 'duration'
                if (value.get('filesize') or 0) > max_bytes:
                    return 'size'

            selected_format = select_video_format(info, max_bytes)
            options.update({'skip_download': False, 'ignore_no_formats_error': False,
                            'format': selected_format,
                            'outtmpl': str(directory / 'source.%(ext)s'), 'merge_output_format': 'mp4',
                            'max_filesize': max_bytes, 'match_filter': filter_video, 'progress_hooks': [progress],
                            'hls_prefer_native': True, 'concurrent_fragment_downloads': 1, 'overwrites': True})
            # Do not retain the initial metadata pass's default (often 4K) selection.
            if info.get('formats'):
                for key in ('requested_formats', 'requested_downloads', 'url', 'format', 'format_id', 'ext', 'protocol', 'filepath', '_filename'):
                    info.pop(key, None)

            # 视频下载与头像/封面/卡片渲染并行执行，消除串行等待。
            wait_started = time.monotonic()
            with video_slot(directory, input_data.get('serializeVideo')), ThreadPoolExecutor(max_workers=1) as card_pool:
                timings['videoWaitMs'] = round((time.monotonic() - wait_started) * 1000)
                card_future = card_pool.submit(build_video_card)
                t_dl = time.monotonic()
                direct_dash_paths = None
                try:
                    if bilibili_direct_info:
                        direct_mode, paths = bilibili_direct_download(info, selected_format, directory, max_bytes)
                        if direct_mode == 'dash':
                            direct_dash_paths = paths
                    elif input_data['platform'] == 'twitter' or (input_data['platform'] == 'douyin' and douyin_direct_info):
                        selected = next((item for item in formats if item.get('format_id') == selected_format), None)
                        if not selected:
                            raise ParseError('format')
                        referer = 'https://x.com/' if input_data['platform'] == 'twitter' else 'https://www.douyin.com/'
                        urls = [selected['url'], *(selected.get('backup_urls') or [])]
                        download_from_candidates(urls, directory / 'source.mp4', max_bytes, referer=referer)
                    else:
                        YoutubeDL = _load_ytdlp()
                        with YoutubeDL(options) as ydl:
                            ydl.process_ie_result(info, download=True)
                except Exception as error:
                    if any(file.is_file() and file.stat().st_size >= max_bytes for file in directory.iterdir()):
                        raise ParseError('size') from None
                    raise ParseError(error_code(error)) from None
                timings['downloadMs'] = round((time.monotonic() - t_dl) * 1000)

                t_mux = time.monotonic()
                if direct_dash_paths:
                    v_path, a_path = direct_dash_paths
                    v_details = _probe_media(v_path)
                    a_details = _probe_media(a_path)
                    duration = float(v_details.get('format', {}).get('duration') or a_details.get('format', {}).get('duration') or info.get('duration') or 0)
                    if duration <= 0 or duration > max_duration:
                        raise ParseError('duration')
                    streams = (v_details.get('streams') or []) + (a_details.get('streams') or [])
                    if not any(stream.get('codec_type') == 'video' for stream in streams):
                        raise ParseError('output')
                    codecs = _codec_args(streams)
                    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file,pipe',
                                    '-i', str(v_path), '-i', str(a_path), '-map', '0:v:0', '-map', '1:a:0?', *codecs,
                                    '-movflags', '+faststart', str(directory / 'video.mp4')], capture_output=True, timeout=120, check=True)
                    v_path.unlink(missing_ok=True)
                    a_path.unlink(missing_ok=True)
                    output_video = directory / 'video.mp4'
                    if not output_video.is_file() or output_video.stat().st_size > max_bytes:
                        raise ParseError('size' if output_video.is_file() else 'output')
                else:
                    source = next((file for file in directory.glob('source.*') if file.suffix in ('.mp4', '.mkv', '.webm', '.flv', '.mov')), None)
                    if not source or source.stat().st_size > max_bytes:
                        raise ParseError('size' if source else 'output')
                    details = _probe_media(source)
                    duration = float(details.get('format', {}).get('duration') or 0)
                    if duration <= 0 or duration > max_duration:
                        raise ParseError('duration')
                    streams = details.get('streams') or []
                    videos = [stream for stream in streams if stream.get('codec_type') == 'video']
                    if not videos:
                        raise ParseError('output')
                    codecs = _codec_args(streams)
                    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file,pipe', '-i', str(source), '-map', '0:v:0', '-map', '0:a:0?', *codecs,
                                    '-movflags', '+faststart', str(directory / 'video.mp4')], capture_output=True, timeout=120, check=True)
                timings['muxMs'] = round((time.monotonic() - t_mux) * 1000)
                result['video'] = 'video.mp4'
                result['duration'] = duration
                card, card_ms = card_future.result()
                timings['cardMs'] = card_ms
                if card:
                    result['card'] = card
            result['timings'] = timings
        else:
            # A known video page must never be reported as a successful text-only parse.
            paths = [urlparse(value).path for value in (url, info.get('webpage_url') or url)]
            known_video = not info.get('is_album') and (info.get('has_video') or input_data['platform'] in ('youtube', 'tiktok')
                or any(re.search(r'/(?:video|shorts|reel|short-video|tv)/', path) for path in paths))
            if known_video and wants_video:
                raise ParseError(extraction_error or 'format')
            # With video parsing disabled the group only gets the title and description.
            if not known_video:
                images_started = time.monotonic()
                with ThreadPoolExecutor(max_workers=2) as asset_pool:
                    avatar_future = asset_pool.submit(resolve_avatar)
                    images_future = asset_pool.submit(download_images, info, directory, max_bytes, input_data['platform'])
                    result['images'] = images_future.result()
                    avatar_file = avatar_future.result()
                timings['downloadMs'] = round((time.monotonic() - images_started) * 1000)
                # 记录实际拿到的像素尺寸，便于判断画质瓶颈在来源、CDN 还是 QQ 转码。
                sizes = []
                for name in result['images']:
                    with open(directory / name, 'rb') as handle:
                        sizes.append(list(image_size(handle.read(65536))))
                if sizes:
                    result['imageSizes'] = sizes
                if result['images']:
                    # 4/6/9 张用宫格，其他数量仅用首张做封面；聊天记录仍包含全部已取原图。
                    card_started = time.monotonic()
                    card = compose_card(directory, input_data['platform'], 'photo', result['title'],
                                        result['description'] or result['title'], result['author'], published, result['images'], avatar_file)
                    timings['cardMs'] = round((time.monotonic() - card_started) * 1000)
                    if card:
                        result['card'] = card
            result['timings'] = timings
    return result


def main():
    input_data = json.load(sys.stdin)
    if input_data.get('action') == 'subscription_card':
        # Rendering only: use the same layout as link parsing without invoking
        # an extractor, loading credentials or making network requests.
        directory = Path(input_data['directory']).resolve()
        files = input_data.get('images') or []
        avatar = input_data.get('avatar') or None
        kind = input_data.get('kind', 'video')
        if input_data.get('platform') not in ('bilibili', 'douyin', 'github', 'game', 'rss') or kind not in ('video', 'photo', 'text') or not isinstance(files, list) or len(files) > MAX_LINK_IMAGES:
            raise ParseError('output')
        for name in files + ([avatar] if avatar else []):
            if not isinstance(name, str) or not re.fullmatch(r'(?:image-\d+|avatar)\.(?:jpg|png|webp|gif)', name):
                raise ParseError('output')
            path = directory / name
            if path.is_symlink() or not path.is_file() or path.stat().st_size > 6 * 1024 * 1024:
                raise ParseError('output')
        return {'card': compose_card(directory, input_data['platform'], kind,
                    clean(input_data.get('title'), 300), clean(input_data.get('description'), 1000),
                    clean(input_data.get('author'), 100), clean(input_data.get('published'), 60), files, avatar,
                    allow_empty=True, caption_lines=6 if files else 10, single_cover=True)}
    if input_data.get('action') == 'game_calendar_card':
        directory = Path(input_data['directory']).resolve()
        return {'card': compose_game_calendar_card(directory, input_data)}
    if input_data.get('action') == 'status':
        try:
            import yt_dlp.version
            ready = bool(shutil.which('ffmpeg') and shutil.which('ffprobe'))
            return {'available': ready, 'version': yt_dlp.version.__version__, 'detail': '解析器已就绪' if ready else '缺少 ffmpeg / ffprobe'}
        except ImportError:
            return {'available': False, 'detail': '缺少 yt-dlp，请安装 requirements-parser.txt 或重建镜像'}
    if input_data.get('action') == 'analyze_bilibili':
        return analyze_bilibili(input_data)
    if input_data.get('action') == 'bilibili_audio':
        return bilibili_audio(input_data)
    if input_data.get('action') == 'bilibili_feed':
        return bilibili_feed(input_data)
    if input_data.get('action') == 'bilibili_user':
        return bilibili_user(input_data)
    return parse(input_data)


if __name__ == '__main__':
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except ParseError as error:
        print(json.dumps({'error': error.code}))
        sys.exit(1)
    except Exception as error:
        print(json.dumps({'error': error_code(error)}))
        sys.exit(1)

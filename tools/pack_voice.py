"""把一段段語音(wav,16 kHz 單聲道)去頭尾靜音、音量拉齊後接成 audio/voice.wav,並印出每段的 [開始秒數, 長度]。
印出來的表要貼到 js/app.js 的 VOICE。用法:python tools/pack_voice.py <放 wav 的資料夾> audio/voice.wav"""
import array, json, os, sys, wave
src, out = sys.argv[1], sys.argv[2]
order = ['prefix', 'suffix', 'generic', 'test'] + ['d%d' % i for i in range(10)] + ['prefixR', 'genericR', 'about', 'minHome', 'ten']
data, sprite = array.array('h'), {}
for k in order:
    w = wave.open(os.path.join(src, k + '.wav'))
    assert w.getframerate() == 16000 and w.getnchannels() == 1
    a = array.array('h'); a.frombytes(w.readframes(w.getnframes()))
    idx = [i for i, v in enumerate(a) if abs(v) > 400]
    a = a[max(0, idx[0] - 320): idx[-1] + 480]
    pk = max(abs(v) for v in a)
    a = array.array('h', [int(v * 30000 / pk) for v in a])
    sprite[k] = [round(len(data) / 16000, 3), round(len(a) / 16000, 3)]
    data.extend(a); data.extend([0] * 800)
o = wave.open(out, 'wb'); o.setnchannels(1); o.setsampwidth(2); o.setframerate(16000); o.writeframes(data.tobytes()); o.close()
print(json.dumps(sprite))

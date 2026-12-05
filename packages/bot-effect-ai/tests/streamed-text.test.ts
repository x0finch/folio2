import { describe, expect, it } from "vitest";
import { streamedText } from "../src/streamed-text";

describe("the text of a finish call that is still being written", () => {
  it.each([
    ["nothing yet", "", ""],
    ["the object just opened", "{", ""],
    ["half a key", '{"te', ""],
    ["a key with no value yet", '{"text"', ""],
    ["a key, a colon and no value yet", '{"text": ', ""],
    ["a value that just opened", '{"text":"', ""],
    ["a value in progress", '{"text":"Hel', "Hel"],
    ["a finished value with more after it", '{"text":"Hello","summary":"Greeted."}', "Hello"],
    ["whitespace around everything", '{ "text" :\n\t"a b', "a b"],
    ["an empty text", '{"text":"","summary":"Nothing to say."}', ""],
  ])("%s", (_, json, text) => {
    expect(streamedText(json)).toBe(text);
  });

  it("decodes escapes as JSON does", () => {
    expect(streamedText(String.raw`{"text":"a\nb \"c\" d\\e \/ \t\r\b\f \u00e9 \u4f60`)).toBe(
      'a\nb "c" d\\e / \t\r\b\f é 你',
    );
  });

  it.each([
    ["a lone backslash", String.raw`{"text":"a\ `.trimEnd(), "a"],
    ["an escape missing its digits", String.raw`{"text":"a\u`, "a"],
    ["an escape with three of four digits", String.raw`{"text":"a\u00e`, "a"],
    ["the same escape once whole", String.raw`{"text":"a\u00e9`, "aé"],
    ["an escaped backslash before the closing quote", String.raw`{"text":"a\\"`, "a\\"],
  ])("holds back %s", (_, json, text) => {
    expect(streamedText(json)).toBe(text);
  });

  it.each([
    ["only its first half", String.raw`{"text":"x\ud83d`, "x"],
    ["its second half begun", String.raw`{"text":"x\ud83d\ `.trimEnd(), "x"],
    ["its second half short of a digit", String.raw`{"text":"x\ud83d\ude0`, "x"],
    ["both halves", String.raw`{"text":"x\ud83d\ude00`, "x😀"],
    ["its first half written raw", '{"text":"x\ud83d', "x"],
    ["both halves written raw", '{"text":"x😀', "x😀"],
  ])("never gives half of a surrogate pair: %s", (_, json, text) => {
    expect(streamedText(json)).toBe(text);
  });

  it("keeps a first half that turns out to have no second, as JSON does", () => {
    expect(streamedText(String.raw`{"text":"x\ud83dy`)).toBe("x\ud83dy");
    expect(streamedText(String.raw`{"text":"x\ud83d\n`)).toBe("x\ud83d\n");
    expect(streamedText(String.raw`{"text":"x\ud83d\u0041`)).toBe("x\ud83dA");
    expect(streamedText(String.raw`{"text":"x\ud83d"}`)).toBe("x\ud83d");
  });

  it("finds text after other keys, whatever their values hold", () => {
    expect(
      streamedText(
        String.raw`{"summary":"They asked for \"text\": \"no\" and a }","topic":"the \"text\":","text":"yes`,
      ),
    ).toBe("yes");
    expect(
      streamedText(
        '{"meta":{"text":"inner","list":["}",{"a":"]"}]},"n":-1.5e3,"ok":true,"none":null,"text":"outer"}',
      ),
    ).toBe("outer");
    expect(streamedText('{"context":"no","text_":"nor this","text":"yes"}')).toBe("yes");
  });

  it("gives nothing while an earlier value is still arriving, even one that mentions text", () => {
    expect(streamedText(String.raw`{"summary":"so far \"text\":\"trap`)).toBe("");
    expect(streamedText('{"meta":{"text":"inner"')).toBe("");
  });

  it.each([
    ["a number", '{"text":12,"summary":"x"}'],
    ["null", '{"text":null'],
    ["an object", '{"text":{"text":"inner"}}'],
    ["not an object at all", '"text"'],
  ])("gives nothing when text is %s", (_, json) => {
    expect(streamedText(json)).toBe("");
  });

  it("only ever grows towards the final text as the arguments arrive", () => {
    const json = String.raw`{"topic":"ETH \"text\":","text":"Line one\nsaid \"hi\" \\ 😀 \ud83d\ude80 \u00e9.","summary":"Told them."}`;
    const final = 'Line one\nsaid "hi" \\ 😀 🚀 é.';
    let previous = "";
    for (let length = 0; length <= json.length; length += 1) {
      const text = streamedText(json.slice(0, length));
      expect(final.startsWith(text)).toBe(true);
      expect(text.startsWith(previous)).toBe(true);
      previous = text;
    }
    expect(previous).toBe(final);
  });
});

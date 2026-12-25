import { plainToInstance } from 'class-transformer';
import { StripTags } from '../strip-tags.decorator';

class Dto {
  @StripTags()
  text!: unknown;
}

describe('StripTags', () => {
  it('removes every tag and trims (ES default import of sanitize-html works at runtime)', () => {
    const out = plainToInstance(Dto, { text: '  <b>Hi</b><script>alert(1)</script> there ' });
    expect(out.text).toBe('Hi there');
  });

  it('leaves non-strings alone', () => {
    expect(plainToInstance(Dto, { text: 5 }).text).toBe(5);
  });
});

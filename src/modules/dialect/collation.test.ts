import { describe, expect, it } from 'vitest';
import { portableCollation } from './collation.js';

describe('portableCollation', () => {
  it('keeps the name within one engine', () => {
    expect(portableCollation('utf8mb4_0900_ai_ci', 'mysql', 'mysql')).toBe('utf8mb4_0900_ai_ci');
    expect(portableCollation('utf8mb4_bin')).toBe('utf8mb4_bin');
  });

  it('drops it between engines of different families', () => {
    expect(portableCollation('utf8mb4_bin', 'mysql', 'postgres')).toBeUndefined();
    expect(portableCollation('SQL_Latin1_General_CP1_CI_AS', 'sqlserver', 'oracle')).toBeUndefined();
  });

  it('between MySQL and MariaDB drops only names the other lacks', () => {
    expect(portableCollation('utf8mb4_0900_ai_ci', 'mysql', 'mariadb')).toBeUndefined();
    expect(portableCollation('utf8mb4_uca1400_ai_ci', 'mariadb', 'mysql')).toBeUndefined();
    expect(portableCollation('utf8mb4_bin', 'mariadb', 'mysql')).toBe('utf8mb4_bin');
  });
});

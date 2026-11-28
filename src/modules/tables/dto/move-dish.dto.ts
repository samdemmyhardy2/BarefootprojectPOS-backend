import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

export class MoveDishDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() tableSplitId!: string;
}

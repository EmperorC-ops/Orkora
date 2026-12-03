import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { MAX_DOOR_LOCATIONS, MAX_LOCATION_LENGTH, REGISTRATION_MODES } from '../../../common/door-registration';

/** An empty box on a form arrives as "". Treat it as "not given". */
const blankToUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/**
 * One guest registered by staff at the door. Name and location are required.
 * Phone or email is required too (checked in the service, so the message can be
 * friendly), because without either there is no way to follow up and no way to
 * catch the same household registering twice.
 */
export class DoorRegisterDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  fullName!: string;

  @IsOptional()
  @Transform(blankToUndefined)
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @Transform(blankToUndefined)
  @IsEmail()
  @MaxLength(180)
  email?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(MAX_LOCATION_LENGTH)
  location!: string;

  /** Answers to the event's registration questions, keyed by field id. */
  @IsOptional()
  @IsObject()
  formResponses?: Record<string, unknown>;

  /**
   * Client-generated id for this submission. A retry after a dropped
   * connection carries the same id and gets the original result back instead of
   * creating a second registration.
   */
  @IsOptional()
  @IsUUID()
  requestId?: string;
}

/** Organizer settings for door registration on one event. */
export class DoorConfigDto {
  @IsOptional()
  @IsString()
  @IsIn(REGISTRATION_MODES as unknown as string[])
  registrationMode?: 'open' | 'door_only';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_DOOR_LOCATIONS)
  @IsString({ each: true })
  @MaxLength(MAX_LOCATION_LENGTH, { each: true })
  locations?: string[];
}

export class DoorRecentQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(MAX_LOCATION_LENGTH)
  location?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
